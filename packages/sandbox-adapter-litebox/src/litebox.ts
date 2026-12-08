// BoxLite (aka Litebox) implementation of SandboxExecutor.
//
// BoxLite (https://github.com/boxlite-ai/boxlite, npm: @boxlite-ai/boxlite)
// is a local-first micro-VM sandbox — each box gets its own kernel via
// Firecracker. Hardware-level isolation, no daemon required, ships a
// Rust core with a Node.js binding. The selling point vs LocalSubprocess:
// real isolation against `rm -rf /` from a prompt-injected agent without
// needing the operator to run docker.
//
// Driver dep is a peer with peerDependenciesMeta.optional — caller installs:
//   pnpm add @boxlite-ai/boxlite
//
// SDK shape (as of @boxlite-ai/boxlite 0.13.x):
//   const box = new SimpleBox({ image, env, volumes, ... })
//   await box.exec("sh", ["-c", command], env, { timeoutSecs })
//   await box.copyIn(hostPath, containerPath)
//   await box.copyOut(containerPath, hostPath)
//   await box.stop()
//
// Lazy-create: BoxLite's box is created on first exec/readFile/writeFile via
// the shared LazySandboxLifecycle FSM, so any configuration that needs to land
// BEFORE creation (volumes, image, env) must be collected via setEnvVars /
// mountMemoryStore / ctor opts while in `idle`. Once creation starts (`creating`
// or `ready`), mutating ops that affect ctor opts throw; once `destroy()` is
// called, all operations fail closed.

import { LazySandboxLifecycle, type ProcessHandle, type SandboxExecutor, type SandboxFactory } from "@open-managed-agents/sandbox";
import { promises as fs, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import { getLogger } from "@open-managed-agents/observability";

const moduleLogger = getLogger("litebox-sandbox");

export interface LiteBoxSandboxOptions {
  /** Container image. Default: `node:22-bookworm` (includes git for Managed repository resources). */
  image?: string;
  /** Optional VM resource limits. */
  memoryMib?: number;
  cpus?: number;
  /** Default per-call timeout (ms). */
  defaultTimeoutMs?: number;
  /** Logger for debug/warn output. */
  logger?: { warn: (msg: string, ctx?: unknown) => void; log: (msg: string) => void };
  /** Optional name (must be unique). */
  name?: string;
  /** Memory blob root on the host — used by mountMemoryStore for the
   *  per-storeId source dir. Falls back to `process.env.MEMORY_BLOB_DIR`
   *  when omitted (back-compat for prior deploys). */
  memoryRoot?: string;
  /** Per-session outputs root on the host — used by mountSessionOutputs.
   *  Falls back to `process.env.FILES_BLOB_DIR` when omitted. */
  outputsRoot?: string;
  /** Host-owned lifecycle root for copy staging. The factory binds this to
   *  the session workdir so crash leftovers are reaped with the session. */
  scratchRoot?: string;
}

interface LiteBoxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}
interface LiteBoxInstance {
  exec(
    cmd: string,
    args: string[],
    env?: Record<string, string>,
    options?: { cwd?: string; user?: string; timeoutSecs?: number },
  ): Promise<LiteBoxExecResult>;
  copyIn(hostPath: string, containerDest: string, options?: unknown): Promise<void>;
  copyOut(containerSrc: string, hostDest: string, options?: unknown): Promise<void>;
  stop(): Promise<void>;
}

export class LiteBoxSandbox implements SandboxExecutor {
  private envVars: Record<string, string> = {};
  private commandSecrets: Array<{ prefix: string; secrets: Record<string, string> }> = [];
  private volumes: Array<{ hostPath: string; guestPath: string; readOnly?: boolean }> = [];
  private readonly lifecycle: LazySandboxLifecycle<LiteBoxInstance>;
  private outputsMount: { tenantId: string; sessionId: string } | null = null;
  private logger: NonNullable<LiteBoxSandboxOptions["logger"]>;
  private tmpRoot: string;

  constructor(private opts: LiteBoxSandboxOptions = {}) {
    this.logger = opts.logger ?? {
      warn: (msg) => moduleLogger.warn({}, msg),
      log: (msg) => moduleLogger.info(msg),
    };
    // Per-instance host scratch dir for copyIn / copyOut staging. Cleaned
    // up on destroy.
    this.tmpRoot = opts.scratchRoot
      ? join(resolve(opts.scratchRoot), ".openma", `litebox-scratch-${Buffer.from(randomBytes(6)).toString("hex")}`)
      : join(tmpdir(), `oma-litebox-${Buffer.from(randomBytes(6)).toString("hex")}`);
    mkdirSync(this.tmpRoot, { recursive: true });
    this.lifecycle = new LazySandboxLifecycle<LiteBoxInstance>({
      name: "LiteBoxSandbox",
      create: () => this.createBox(),
      destroy: (box) => this.stopBox(box),
      cleanup: async () => {
        this.outputsMount = null;
        this.volumes = [];
        await removeBestEffort(this.tmpRoot, true);
      },
    });
  }

  async exec(command: string, timeout?: number): Promise<string> {
    const box = await this.ensureBox();
    const env = this.buildEnv(command);
    const timeoutMs = timeout ?? this.opts.defaultTimeoutMs ?? 120_000;
    try {
      const r = await box.exec("sh", ["-c", command], env, {
        cwd: "/workspace",
        timeoutSecs: Math.max(1, Math.ceil(timeoutMs / 1000)),
      });
      const separator = r.stdout.length > 0 && !r.stdout.endsWith("\n") ? "\n" : "";
      const combined =
        (r.stdout + (r.stderr ? `${separator}${r.stderr}` : "")).replace(/\s+$/, "") +
        (r.exitCode !== 0 ? `\n[exit ${r.exitCode}]` : "");
      return combined;
    } catch (err) {
      return `[error: ${(err as Error).message}]`;
    }
  }

  async startProcess(_command: string): Promise<ProcessHandle | null> {
    // BoxLite's exec is blocking; backgrounding would need a separate API
    // (and a ProcessHandle bookkeeping pass). Returning null keeps the
    // harness's startProcess callers correct — they fall back to exec
    // with a longer timeout.
    return null;
  }

  async setEnvVars(envVars: Record<string, string>): Promise<void> {
    this.envVars = { ...this.envVars, ...envVars };
  }

  registerCommandSecrets(commandPrefix: string, secrets: Record<string, string>): void {
    this.commandSecrets.push({ prefix: commandPrefix, secrets });
  }

  async mountMemoryStore(opts: {
    storeName: string;
    storeId: string;
    readOnly: boolean;
  }): Promise<void> {
    this.lifecycle.assertNotDestroyed();
    if (this.lifecycle.phase !== "idle") {
      throw new Error(
        "LiteBoxSandbox.mountMemoryStore: box already created — mounts must " +
        "be configured before the first exec/readFile/writeFile call",
      );
    }
    const memoryRoot = this.opts.memoryRoot
      ? resolve(this.opts.memoryRoot)
      : process.env.MEMORY_BLOB_DIR
        ? resolve(process.env.MEMORY_BLOB_DIR)
        : null;
    if (!memoryRoot) {
      throw new Error(
        "LiteBoxSandbox.mountMemoryStore: memoryRoot not provided (constructor) " +
        "and MEMORY_BLOB_DIR env var not set — set one of them so mounts can " +
        "find the on-disk content",
      );
    }
    if (!this.opts.memoryRoot && process.env.MEMORY_BLOB_DIR) {
      this.logger.warn(
        "LiteBoxSandbox.mountMemoryStore falling back to MEMORY_BLOB_DIR env var; " +
        "wire ctx.memoryRoot through SandboxFactoryContext to remove the warning",
      );
    }
    const hostPath = join(memoryRoot, opts.storeId);
    mkdirSync(hostPath, { recursive: true });
    const guestPath = `/mnt/memory/${opts.storeName}`;
    this.volumes.push({ hostPath, guestPath, readOnly: opts.readOnly });
  }

  sessionOutputMountCapabilities(): { durability: "durable" } | null {
    return this.opts.outputsRoot || process.env.FILES_BLOB_DIR
      ? { durability: "durable" }
      : null;
  }

  async mountSessionOutputs(opts: {
    tenantId: string;
    sessionId: string;
  }): Promise<void> {
    this.lifecycle.assertNotDestroyed();
    // The same outputs mounted again (the host mounts them at create, then
    // the storage Port attaches them on open) is already in place.
    if (this.outputsMount?.tenantId === opts.tenantId && this.outputsMount.sessionId === opts.sessionId) return;
    if (this.lifecycle.phase !== "idle") {
      throw new Error(
        "LiteBoxSandbox.mountSessionOutputs: box already created — mounts must " +
        "be configured before the first exec/readFile/writeFile call",
      );
    }
    const outputsRoot = this.opts.outputsRoot
      ? resolve(this.opts.outputsRoot)
      : process.env.FILES_BLOB_DIR
        ? resolve(process.env.FILES_BLOB_DIR)
        : null;
    if (!outputsRoot) {
      throw new Error(
        "LiteBoxSandbox.mountSessionOutputs: outputsRoot not provided (constructor) " +
        "and FILES_BLOB_DIR env var not set — set one of them so mounts have " +
        "a host directory to bind",
      );
    }
    if (!this.opts.outputsRoot && process.env.FILES_BLOB_DIR) {
      this.logger.warn(
        "LiteBoxSandbox.mountSessionOutputs falling back to FILES_BLOB_DIR env var; " +
        "wire ctx.outputsRoot through SandboxFactoryContext to remove the warning",
      );
    }
    const hostPath = join(outputsRoot, opts.tenantId, opts.sessionId);
    mkdirSync(hostPath, { recursive: true });
    this.volumes.push({ hostPath, guestPath: "/mnt/session/outputs", readOnly: false });
    this.outputsMount = { tenantId: opts.tenantId, sessionId: opts.sessionId };
  }

  async readFile(path: string): Promise<string> {
    const box = await this.ensureBox();
    const tmp = join(this.tmpRoot, `read-${Buffer.from(randomBytes(6)).toString("hex")}`);
    try {
      await box.copyOut(this.normalise(path), tmp);
      return await fs.readFile(tmp, "utf8");
    } finally {
      await removeBestEffort(tmp);
    }
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    const box = await this.ensureBox();
    const tmp = join(this.tmpRoot, `read-${Buffer.from(randomBytes(6)).toString("hex")}`);
    try {
      await box.copyOut(this.normalise(path), tmp);
      const buf = await fs.readFile(tmp);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } finally {
      await removeBestEffort(tmp);
    }
  }

  async writeFile(path: string, content: string): Promise<string> {
    const box = await this.ensureBox();
    const tmp = join(this.tmpRoot, `write-${Buffer.from(randomBytes(6)).toString("hex")}`);
    const target = this.normalise(path);
    await fs.writeFile(tmp, content, "utf8");
    try {
      await this.copyIntoBox(box, tmp, target);
    } finally {
      await removeBestEffort(tmp);
    }
    return target;
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    const box = await this.ensureBox();
    const tmp = join(this.tmpRoot, `write-${Buffer.from(randomBytes(6)).toString("hex")}`);
    const target = this.normalise(path);
    await fs.writeFile(tmp, bytes);
    try {
      await this.copyIntoBox(box, tmp, target);
    } finally {
      await removeBestEffort(tmp);
    }
    return target;
  }

  async destroy(): Promise<void> {
    await this.lifecycle.destroy();
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private ensureBox(): Promise<LiteBoxInstance> {
    return this.lifecycle.ensure();
  }

  private async stopBox(box: LiteBoxInstance): Promise<void> {
    try {
      await box.stop();
    } catch (err) {
      this.logger.warn(`destroy stop failed: ${(err as Error).message}`);
    }
  }

  private async createBox(): Promise<LiteBoxInstance> {
    type LiteBoxModule = {
      SimpleBox: new (options: {
        image?: string;
        memoryMib?: number;
        cpus?: number;
        name?: string;
        volumes?: Array<{ hostPath: string; guestPath: string; readOnly?: boolean }>;
        network?: { mode: "enabled" | "disabled"; allowNet?: string[] };
      }) => LiteBoxInstance;
    };
    const mod = (await import(
      /* @vite-ignore */ "@boxlite-ai/boxlite" as string,
    ).catch((err) => {
      throw new Error(
        `LiteBoxSandbox: failed to load '@boxlite-ai/boxlite' — ` +
        `pnpm add @boxlite-ai/boxlite (cause: ${String(err)})`,
      );
    })) as LiteBoxModule;
    this.logger.log(`creating box (image=${this.opts.image ?? "node:22-bookworm"})`);
    // The default jailer wraps the VM in bwrap, which cannot mount /proc when
    // BoxLite itself runs inside a Docker container (unprivileged user ns does
    // not own the PID ns -> EPERM, "The VM failed to start"). LITEBOX_JAILER=0
    // opts out of the jailer; the micro-VM kernel boundary remains active.
    const jailerEnabled = !("0" === process.env.LITEBOX_JAILER || "false" === String(process.env.LITEBOX_JAILER).toLowerCase());
    const box = new mod.SimpleBox({
      image: this.opts.image ?? "node:22-bookworm",
      memoryMib: this.opts.memoryMib,
      cpus: this.opts.cpus,
      name: this.opts.name,
      volumes: [...this.volumes],
      network: { mode: "enabled" },
      ...(jailerEnabled ? {} : { security: { jailerEnabled: false } }),
    });
    try {
      const workspace = await box.exec("mkdir", ["-p", "/workspace"]);
      if (workspace.exitCode !== 0) {
        throw new Error(
          `LiteBoxSandbox could not initialize /workspace: ${workspace.stderr || workspace.stdout}`,
        );
      }
      return box;
    } catch (err) {
      try {
        await box.stop();
      } catch (stopErr) {
        this.logger.warn(`create rollback stop failed: ${(stopErr as Error).message}`);
      }
      throw err;
    }
  }

  /**
   * /workspace/foo → /workspace/foo (BoxLite has no opinion on workdir
   * by default; the harness assumes /workspace exists). We don't rewrite
   * paths the way LocalSubprocess does because BoxLite IS isolated, and
   * /workspace is just a regular dir inside the VM's rootfs.
   */
  private normalise(p: string): string {
    if (p.startsWith("/")) return p;
    return `/workspace/${p}`;
  }

  private buildEnv(command: string): Record<string, string> {
    const out: Record<string, string> = { ...this.envVars };
    // Command-scoped secrets must survive shell compound wrapping: the session
    // repository checkout runs `(git … && git …) || git …` as a single exec, so
    // match prefixes against the command without its leading shell syntax.
    const normalized = command.trimStart().replace(/^\(\s*/u, "");
    for (const { prefix, secrets } of this.commandSecrets) {
      if (normalized.startsWith(prefix)) Object.assign(out, secrets);
    }
    return out;
  }

  private async copyIntoBox(
    box: LiteBoxInstance,
    hostPath: string,
    target: string,
  ): Promise<void> {
    const prepared = await box.exec("mkdir", ["-p", dirname(target)]);
    if (prepared.exitCode !== 0) {
      throw new Error(
        `LiteBoxSandbox could not create ${dirname(target)}: ${prepared.stderr || prepared.stdout}`,
      );
    }
    await box.copyIn(hostPath, target);
  }
}

async function removeBestEffort(path: string, recursive = false): Promise<void> {
  try {
    await fs.rm(path, { recursive, force: true });
  } catch {
    // Scratch cleanup must never mask the sandbox operation's outcome.
  }
}

// ── Factory (DIP entry point) ───────────────────────────────────────

export const sandboxFactory: SandboxFactory = Object.assign(async (ctx: Parameters<SandboxFactory>[0], env: Parameters<SandboxFactory>[1]) => {
  return new LiteBoxSandbox({
    // An Environment-selected catalog image overrides the process default.
    image: ctx.image?.reference ?? env.SANDBOX_IMAGE,
    memoryMib: env.LITEBOX_MEMORY_MIB ? Number(env.LITEBOX_MEMORY_MIB) : undefined,
    cpus: env.LITEBOX_CPUS ? Number(env.LITEBOX_CPUS) : undefined,
    name: ctx.allocationId === undefined ? `oma-${ctx.sessionId}`
      : `oma-${createHash("sha256").update(JSON.stringify([ctx.workspaceId, ctx.environmentId, ctx.sessionId, ctx.allocationId])).digest("hex").slice(0, 30)}`,
    memoryRoot: ctx.memoryRoot,
    outputsRoot: ctx.outputsRoot,
    scratchRoot: ctx.workdir,
  });
}, { capabilities: { allocationIsolation: true, mountsFixedAtCreate: true } });
