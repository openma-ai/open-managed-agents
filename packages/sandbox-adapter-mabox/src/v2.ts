// Native Sandbox SDK v2 adapter for mabox (`SandboxAdapterPort<MaboxSandbox>`).
//
// lifecycle      handle "changes" (unique provider sandbox ID per allocation)
// acquire        `op: "create"` from image or `op: "fork"` (`restore_mode: "disk"`)
//                from an environment snapshot; writes `{workspaceId, sessionId}`
//                labels and applies `plan.egress` allowlist onto `policy.network`
// attach         `op: "get"` + wake via `op: "resume"` if Paused/Dormant ("gone" on 404/Stopped)
// keepAlive      `renewLease({ ttlMs })` ("gone" on 404/Stopped/destroyed)
// pause/resume   `op: "pause"` (kind "self") / `attach`; `kind: "snapshot"` forks new VM
// checkpoint     `pause` + `resume` (kind "snapshot", ref `<tenant>:<sandboxId>:<checkpointId>`)
// snapshotEnvironment  commits a disk-restorable checkpoint (`{ adapter: "mabox", ref }`)
// deleteEnvironmentSnapshot / discard  `DELETE /v1/sandboxes/:id/checkpoints/:cpId`
// release        idempotent `op: "destroy"` by serialized handle (orphan reaping)
// list           `GET /v1/sandboxes?tenant=...&label=...` (active running/paused)
import { createHash, randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import {
  RetryableSandboxError,
  SandboxGoneError,
  type Acquired,
  type EnvironmentSnapshotRef,
  type ResumeRef,
  type SandboxHandle,
  type SandboxLifecyclePort,
  type SandboxPlan,
} from "@open-managed-agents/sandbox";
import { compileFirewall } from "@open-managed-agents/sandbox-port-kit/firewall";
import {
  SandboxAssemblyError,
  type SandboxAdapterPort,
  type SandboxVendorPort,
} from "@open-managed-agents/sandbox-port-kit/ports";
import {
  MaboxApiError,
  MaboxHttpClient,
  MaboxSandbox,
  prepareMaboxWorkspace,
  type MaboxNetworkPolicyWire,
  type MaboxOptions,
  type MaboxSandboxRecord,
} from "./mabox";

export interface MaboxV2AdapterOptions {
  connection: MaboxOptions;
  /** Lease TTL renewed by keepAlive. Must exceed `plan.idleMs`. */
  leaseMs?: number;
  /** Continuous-run lifetime cap, or `null` when mabox has no hard cap. */
  maxLifetimeMs?: number | null;
  /** Platform channels (e.g. control-plane gateway hosts) allowed when a
   *  limited egress firewall is compiled onto `policy.network`. */
  channels?: string[];
  /** Optional setup shell commands executed on fresh allocations. */
  setup?: string;
}

export const MABOX_SANDBOX_DIRECTORIES = "mkdir -p /workspace /mnt/session/outputs /mnt/memory";

const textDecoder = new TextDecoder();

function randomId(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

function isGoneError(error: unknown): boolean {
  if (error instanceof MaboxApiError) return error.status === 404;
  if (error instanceof Error) {
    return /has been destroyed|is stopped|not found/iu.test(error.message);
  }
  return false;
}

function mapError(error: unknown): Error {
  if (error instanceof RetryableSandboxError || error instanceof SandboxGoneError) return error;
  if (error instanceof MaboxApiError) {
    if (error.status === 429 || error.status === 503 || error.status === 502 || error.status === 504) {
      return new RetryableSandboxError(error.message, 1_000, { cause: error });
    }
    if (error.status === 404) {
      return new SandboxGoneError(error.message, { cause: error });
    }
  }
  return error instanceof Error ? error : new Error(String(error));
}

function encodeSnapshotRef(tenant: string, sandboxId: string, checkpointId: string): string {
  return `${encodeURIComponent(tenant)}:${encodeURIComponent(sandboxId)}:${encodeURIComponent(checkpointId)}`;
}

function decodeSnapshotRef(ref: string): { tenant: string; sandboxId: string; checkpointId: string } {
  const parts = ref.split(":");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    throw new Error(`Invalid mabox snapshot ref: ${JSON.stringify(ref)}`);
  }
  return {
    tenant: decodeURIComponent(parts[0]!),
    sandboxId: decodeURIComponent(parts[1]!),
    checkpointId: decodeURIComponent(parts[2]!),
  };
}

function buildNetworkPolicyForPlan(
  plan: SandboxPlan,
  base: MaboxNetworkPolicyWire | undefined,
  channels: string[],
): MaboxNetworkPolicyWire | undefined {
  if (plan.egress === null) return base;
  const rules = compileFirewall(plan.egress, {
    gateway: { hosts: [] },
    channels,
  });
  if (rules.mode === "open") {
    return base ?? {
      default_ingress: "Deny",
      default_egress: "Allow",
      rules: [],
    };
  }
  const mergedAllowed = [...new Set([...(base?.allowed_hosts ?? []), ...rules.allowHosts])];
  return {
    default_ingress: "Deny",
    default_egress: "Deny",
    rules: [],
    allowed_hosts: mergedAllowed,
    ...(base?.blocked_hosts?.length ? { blocked_hosts: [...base.blocked_hosts] } : {}),
    ...(base?.allow_private_ips !== undefined ? { allow_private_ips: base.allow_private_ips } : {}),
    ...(base?.mode !== undefined ? { mode: base.mode } : {}),
  };
}

function buildV2SandboxId(prefix: string, labels: SandboxPlan["labels"]): string {
  const salt = randomBytes(4).toString("hex");
  const digest = createHash("sha256")
    .update(JSON.stringify([labels.workspaceId, labels.sessionId]))
    .digest("hex")
    .slice(0, 12);
  return `${prefix}-${digest}-${salt}`;
}

export function createMaboxV2Adapter(options: MaboxV2AdapterOptions): SandboxAdapterPort<MaboxSandbox> {
  const connection = options.connection;
  const leaseMs = options.leaseMs ?? connection.leaseTtlMs;
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new SandboxAssemblyError("Mabox leaseMs must be a positive integer");
  }
  const maxLifetimeMs = options.maxLifetimeMs !== undefined
    ? options.maxLifetimeMs
    : (connection.hardTtlMs ?? null);
  if (maxLifetimeMs !== null && (!Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs <= 0)) {
    throw new SandboxAssemblyError("Mabox maxLifetimeMs must be a positive integer or null");
  }

  const client = new MaboxHttpClient(connection);
  const channels = options.channels ?? [];

  const handleOf = (runtime: MaboxSandbox): SandboxHandle => ({
    provider: "mabox",
    runtimeId: runtime.id,
    metadata: { tenant: runtime.tenant },
  });

  const requireOwn = (value: { provider: string }) => {
    if (value.provider !== "mabox") {
      throw new Error(`Mabox adapter received a ${value.provider} reference`);
    }
  };

  const requireOwnSnapshot = (value: EnvironmentSnapshotRef) => {
    if (value.adapter !== "mabox") {
      throw new Error(`Mabox adapter received an environment snapshot of adapter ${value.adapter}`);
    }
  };

  const assertIdleWithinLimits = (plan: SandboxPlan) => {
    if (plan.idleMs >= leaseMs) {
      throw new Error(`Mabox leaseMs (${leaseMs}) must exceed the plan idleMs (${plan.idleMs})`);
    }
    if (maxLifetimeMs !== null && plan.idleMs >= maxLifetimeMs) {
      throw new SandboxAssemblyError(
        `Mabox maxLifetimeMs (${maxLifetimeMs}) must exceed the plan idleMs (${plan.idleMs})`,
      );
    }
  };

  async function finalizeFreshRuntime(record: MaboxSandboxRecord): Promise<Acquired<MaboxSandbox>> {
    const initial = new MaboxSandbox(client, record, connection);
    try {
      const { workspaceRoot, guestUpstreamProxy } = await prepareMaboxWorkspace(initial);
      const runtime = new MaboxSandbox(client, record, connection, workspaceRoot, guestUpstreamProxy);
      const setupScript = [MABOX_SANDBOX_DIRECTORIES, options.setup].filter(Boolean).join("\n");
      const res = await runtime.execRaw("/bin/sh", ["-c", `set -eu\n${setupScript}`], { cwd: null });
      if (res.exitCode !== 0) {
        throw new Error(
          `Mabox sandbox setup failed (exit ${res.exitCode}): ${textDecoder.decode(res.stderr || res.stdout).slice(0, 300)}`,
        );
      }
      return { runtime, handle: handleOf(runtime) };
    } catch (error) {
      await initial.destroy().catch(() => undefined);
      throw mapError(error);
    }
  }

  async function forkFromSnapshot(
    encodedRef: string,
    plan: SandboxPlan,
    restoreMode: "disk" | "auto" | undefined,
    signal: AbortSignal,
  ): Promise<Acquired<MaboxSandbox> | "gone"> {
    signal.throwIfAborted();
    assertIdleWithinLimits(plan);
    const { tenant: sourceTenant, sandboxId: sourceSandbox, checkpointId } = decodeSnapshotRef(encodedRef);
    const childId = buildV2SandboxId("oma-fork", plan.labels);
    const labels: Record<string, string> = {
      workspaceId: plan.labels.workspaceId,
      sessionId: plan.labels.sessionId,
    };
    const network = buildNetworkPolicyForPlan(plan, connection.network, channels);

    let targetNode = connection.nodeId;
    if (!targetNode) {
      if (connection.pool) {
        targetNode = "auto";
      } else {
        try {
          const source = await client.command<MaboxSandboxRecord>(
            { op: "get", tenant: sourceTenant, sandbox: sourceSandbox },
            signal,
          );
          targetNode = source.assigned_node ?? undefined;
        } catch {
          // Source sandbox may already be destroyed while checkpoint persists.
        }
        targetNode ??= await client.selectHealthyNode(connection.vcpuCount, connection.memoryMib);
      }
    }

    let forked: { operation_id: string; sandbox: MaboxSandboxRecord };
    try {
      forked = await client.command<{ operation_id: string; sandbox: MaboxSandboxRecord }>(
        {
          op: "fork",
          source_tenant: sourceTenant,
          source_sandbox: sourceSandbox,
          child_tenant: connection.tenant,
          child_sandbox: childId,
          checkpoint_id: checkpointId,
          idempotency_key: randomId("fork"),
          now_unix_ms: Date.now(),
          ...(restoreMode ? { restore_mode: restoreMode } : {}),
          policy_override: {
            labels,
            ...(network ? { network } : {}),
          },
        },
        signal,
      );
    } catch (error) {
      if (isGoneError(error)) return "gone";
      throw mapError(error);
    }

    const assigned = await client.command<{ operation_id: string; sandbox: MaboxSandboxRecord }>(
      {
        op: "assign",
        tenant: connection.tenant,
        sandbox: childId,
        node_id: targetNode,
        expected_revision: forked.sandbox.revision,
        idempotency_key: randomId("assign"),
      },
      signal,
    );
    const op = await client.waitForOperation(assigned.operation_id, connection.readyTimeoutMs);
    if (op.phase === "Failed") {
      throw new Error(op.error ?? `Mabox fork assign failed for ${childId}`);
    }
    const running = await client.waitForObservedState(
      connection.tenant,
      childId,
      "Running",
      connection.readyTimeoutMs,
    );
    return finalizeFreshRuntime(running);
  }

  async function startFromImage(
    imageRef: string,
    plan: SandboxPlan,
    signal: AbortSignal,
  ): Promise<Acquired<MaboxSandbox> | "gone"> {
    signal.throwIfAborted();
    assertIdleWithinLimits(plan);
    const sandboxId = buildV2SandboxId("oma", plan.labels);
    const nodeId = connection.nodeId
      ?? (connection.pool ? "auto" : await client.selectHealthyNode(connection.vcpuCount, connection.memoryMib));
    const labels: Record<string, string> = {
      workspaceId: plan.labels.workspaceId,
      sessionId: plan.labels.sessionId,
    };
    const network = buildNetworkPolicyForPlan(plan, connection.network, channels);

    const policy: Record<string, unknown> = { labels };
    if (connection.profile) policy.profile = connection.profile;
    if (connection.pool) policy.pool = connection.pool;
    if (connection.diskSizeMib !== undefined) policy.disk_size_mib = connection.diskSizeMib;
    if (network) policy.network = network;

    let created: { operation_id: string; sandbox: MaboxSandboxRecord };
    try {
      created = await client.command<{ operation_id: string; sandbox: MaboxSandboxRecord }>(
        {
          op: "create",
          tenant: connection.tenant,
          sandbox: sandboxId,
          ...(connection.template ? { template: connection.template } : {}),
          ...(connection.profile ? { profile: connection.profile } : {}),
          ...(connection.pool ? { pool: connection.pool } : {}),
          labels,
          spec: {
            image_ref: imageRef,
            vcpu_count: connection.vcpuCount,
            memory_mib: connection.memoryMib,
            ...(connection.diskSizeMib !== undefined ? { disk_size_mib: connection.diskSizeMib } : {}),
            ...(maxLifetimeMs !== null ? { hard_ttl_ms: maxLifetimeMs } : {}),
            lease_ttl_ms: leaseMs,
            renewal_window_ms: connection.renewalWindowMs,
          },
          policy,
          idempotency_key: randomId("create"),
          now_unix_ms: Date.now(),
        },
        signal,
      );
    } catch (error) {
      if (isGoneError(error)) return "gone";
      throw mapError(error);
    }

    const assigned = await client.command<{ operation_id: string; sandbox: MaboxSandboxRecord }>(
      {
        op: "assign",
        tenant: connection.tenant,
        sandbox: sandboxId,
        node_id: nodeId,
        expected_revision: created.sandbox.revision,
        idempotency_key: randomId("assign"),
      },
      signal,
    );
    const op = await client.waitForOperation(assigned.operation_id, connection.readyTimeoutMs);
    if (op.phase === "Failed") {
      throw new Error(op.error ?? `Mabox assign failed for ${sandboxId}`);
    }
    const running = await client.waitForObservedState(
      connection.tenant,
      sandboxId,
      "Running",
      connection.readyTimeoutMs,
    );
    return finalizeFreshRuntime(running);
  }

  async function attachHandle(
    handle: SandboxHandle,
    signal: AbortSignal,
  ): Promise<Acquired<MaboxSandbox> | "gone"> {
    requireOwn(handle);
    signal.throwIfAborted();
    const tenant = typeof handle.metadata?.tenant === "string" && handle.metadata.tenant.length > 0
      ? handle.metadata.tenant
      : connection.tenant;

    let record: MaboxSandboxRecord;
    try {
      record = await client.command<MaboxSandboxRecord>(
        { op: "get", tenant, sandbox: handle.runtimeId },
        signal,
      );
    } catch (error) {
      if (isGoneError(error)) return "gone";
      throw mapError(error);
    }

    const observed = record.observed.toLowerCase();
    if (observed === "stopped" || observed === "failed") return "gone";
    if (observed === "paused" || observed === "dormant") {
      try {
        const resumed = await client.command<{ operation_id: string; sandbox: MaboxSandboxRecord }>(
          {
            op: "resume",
            tenant,
            sandbox: handle.runtimeId,
            expected_revision: record.revision,
            idempotency_key: randomId("resume"),
          },
          signal,
        );
        const op = await client.waitForOperation(resumed.operation_id, connection.readyTimeoutMs);
        if (op.phase === "Failed") {
          throw new Error(op.error ?? `Mabox resume failed for ${handle.runtimeId}`);
        }
        record = await client.waitForObservedState(tenant, handle.runtimeId, "Running", connection.readyTimeoutMs);
      } catch (error) {
        if (isGoneError(error)) return "gone";
        throw mapError(error);
      }
    }

    const attached = new MaboxSandbox(client, record, connection);
    const { workspaceRoot, guestUpstreamProxy } = await prepareMaboxWorkspace(attached);
    const runtime = new MaboxSandbox(client, record, connection, workspaceRoot, guestUpstreamProxy);
    return { runtime, handle: handleOf(runtime) };
  }

  const lifecycle: SandboxLifecyclePort<MaboxSandbox> = {
    handle: "changes",
    maxLifetimeMs,

    async acquire(input) {
      if ("environmentSnapshot" in input.plan.from) {
        requireOwnSnapshot(input.plan.from.environmentSnapshot);
        return forkFromSnapshot(input.plan.from.environmentSnapshot.ref, input.plan, "disk", input.signal);
      }
      return startFromImage(input.plan.from.image, input.plan, input.signal);
    },

    attach(input) {
      return attachHandle(input.handle, input.signal);
    },

    async keepAlive(input) {
      try {
        await input.runtime.renewLease({ ttlMs: input.ttlMs ?? leaseMs });
        return "alive";
      } catch (error) {
        if (isGoneError(error)) return "gone";
        throw mapError(error);
      }
    },

    async checkpoint(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      const kind = input.runtime.runtimeCapabilities().checkpoint.includes("memory") ? "memory" : "filesystem";
      try {
        const cp = await input.runtime.checkpoint({ kind });
        return {
          provider: "mabox",
          ref: encodeSnapshotRef(input.runtime.tenant, input.runtime.id, cp.checkpointId),
          kind: "snapshot",
          metadata: { source: input.handle.runtimeId, checkpointId: cp.checkpointId, tenant: input.runtime.tenant },
        };
      } catch (error) {
        throw mapError(error);
      }
    },

    async pause(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      const kind = input.runtime.runtimeCapabilities().suspend.includes("memory") ? "memory" : "filesystem";
      try {
        await input.runtime.suspend({ kind });
        return {
          provider: "mabox",
          ref: input.handle.runtimeId,
          kind: "self",
          metadata: { tenant: input.runtime.tenant },
        };
      } catch (error) {
        throw mapError(error);
      }
    },

    async resume(input) {
      requireOwn(input.ref);
      if (input.ref.kind === "self") {
        return attachHandle(
          { provider: "mabox", runtimeId: input.ref.ref, metadata: input.ref.metadata },
          input.signal,
        );
      }
      return forkFromSnapshot(input.ref.ref, input.plan, "auto", input.signal);
    },

    async release(input) {
      requireOwn(input.handle);
      const tenant = typeof input.handle.metadata?.tenant === "string" && input.handle.metadata.tenant.length > 0
        ? input.handle.metadata.tenant
        : connection.tenant;
      let record: MaboxSandboxRecord;
      try {
        record = await client.command<MaboxSandboxRecord>({
          op: "get",
          tenant,
          sandbox: input.handle.runtimeId,
        });
      } catch (error) {
        if (isGoneError(error)) return;
        throw mapError(error);
      }
      if (record.observed.toLowerCase() === "stopped") return;
      try {
        const destroyed = await client.command<{ operation_id: string; sandbox: MaboxSandboxRecord }>({
          op: "destroy",
          tenant,
          sandbox: input.handle.runtimeId,
          expected_revision: record.revision,
          idempotency_key: randomId("destroy"),
        });
        const op = await client.waitForOperation(destroyed.operation_id, connection.readyTimeoutMs);
        if (op.phase === "Failed") {
          throw new Error(op.error ?? `Mabox destroy failed for ${input.handle.runtimeId}`);
        }
        await client.waitForObservedState(tenant, input.handle.runtimeId, "Stopped", connection.readyTimeoutMs);
      } catch (error) {
        if (!isGoneError(error)) throw mapError(error);
      }
    },

    async discard(input) {
      requireOwn(input.ref);
      if (input.ref.kind === "self") return;
      const { tenant, sandboxId, checkpointId } = decodeSnapshotRef(input.ref.ref);
      try {
        await client.deleteCheckpoint(tenant, sandboxId, checkpointId);
      } catch (error) {
        if (!isGoneError(error)) throw mapError(error);
      }
    },

    async snapshotEnvironment(input): Promise<EnvironmentSnapshotRef> {
      input.signal.throwIfAborted();
      try {
        const cp = await input.runtime.checkpoint({
          kind: "filesystem",
          name: `oma-env-${input.handle.runtimeId.slice(0, 24)}`,
        });
        return {
          adapter: "mabox",
          ref: encodeSnapshotRef(input.runtime.tenant, input.runtime.id, cp.checkpointId),
        };
      } catch (error) {
        throw mapError(error);
      }
    },

    async deleteEnvironmentSnapshot(input) {
      requireOwnSnapshot(input.ref);
      const { tenant, sandboxId, checkpointId } = decodeSnapshotRef(input.ref.ref);
      try {
        await client.deleteCheckpoint(tenant, sandboxId, checkpointId);
      } catch (error) {
        if (!isGoneError(error)) throw mapError(error);
      }
    },

    async list(input) {
      const labelFilter = Object.fromEntries(
        Object.entries(input.labels).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      );
      const found: Awaited<ReturnType<SandboxLifecyclePort<MaboxSandbox>["list"]>> = [];
      let cursor: string | undefined;
      while (true) {
        input.signal.throwIfAborted();
        const page = await client
          .listSandboxes({
            tenant: connection.tenant,
            labels: labelFilter,
            limit: 100,
            ...(cursor ? { cursor } : {}),
            signal: input.signal,
          })
          .catch((error: unknown) => {
            throw mapError(error);
          });
        for (const rec of page.sandboxes) {
          const observed = rec.observed.toLowerCase();
          if (observed === "stopped" || observed === "failed") continue;
          const labels = rec.policy?.labels ?? {};
          const workspaceId = labels.workspaceId;
          const sessionId = labels.sessionId;
          if (workspaceId === undefined || sessionId === undefined) continue;
          if (labelFilter.workspaceId !== undefined && workspaceId !== labelFilter.workspaceId) continue;
          if (labelFilter.sessionId !== undefined && sessionId !== labelFilter.sessionId) continue;
          found.push({
            handle: {
              provider: "mabox",
              runtimeId: rec.sandbox,
              metadata: { tenant: rec.tenant },
            },
            labels: { workspaceId, sessionId },
            createdAt: rec.last_activity_unix_ms
              ? new Date(rec.last_activity_unix_ms).toISOString()
              : new Date(0).toISOString(),
          });
        }
        if (!page.next_cursor) break;
        cursor = page.next_cursor;
      }
      return found;
    },
  };

  const vendor: SandboxVendorPort<MaboxSandbox> = {
    networkEnforcement: "enforced",
    sandboxIdentity: (runtime) => runtime.id,
    async exec(runtime, cmd, opts) {
      if (opts?.stdin !== undefined) {
        const res = await runtime.execRaw(
          "/bin/sh",
          ["-c", 'printf "%s" "$MABOX_STDIN_B64" | base64 -d | /bin/sh -c "$1"', "--", cmd],
          {
            env: {
              ...runtime.commandEnv(cmd),
              MABOX_STDIN_B64: Buffer.from(opts.stdin, "utf8").toString("base64"),
            },
            timeoutMs: opts.timeoutMs,
          },
        );
        return {
          exitCode: res.exitCode,
          stdout: textDecoder.decode(res.stdout),
          stderr: textDecoder.decode(res.stderr),
        };
      }
      const res = await runtime.execRaw("/bin/sh", ["-c", cmd], {
        env: runtime.commandEnv(cmd),
        timeoutMs: opts?.timeoutMs,
      });
      return {
        exitCode: res.exitCode,
        stdout: textDecoder.decode(res.stdout),
        stderr: textDecoder.decode(res.stderr),
      };
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        if (error instanceof MaboxApiError && error.status === 404 && !error.message.toLowerCase().includes("sandbox not found")) {
          return null;
        }
        if (error instanceof Error && /no such file|not found|exit 1/iu.test(error.message)) {
          return null;
        }
        throw mapError(error);
      }
    },
    async writeFile(runtime, path, bytes) {
      await runtime.writeFileBytes(path, bytes);
    },
    setEnv(runtime, env) {
      return runtime.setEnvVars(env);
    },
    asSandboxPort: (runtime) => runtime,
  };

  return { name: "mabox", lifecycle, vendor };
}
