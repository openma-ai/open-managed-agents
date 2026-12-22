// BoxLite (aka Litebox) implementation of FullHarnessSandboxPort.
//
// BoxLite (https://github.com/boxlite-ai/boxlite, npm: @boxlite-ai/boxlite)
// is a local-first micro-VM sandbox — each box gets its own kernel via
// Firecracker / libkrun. Hardware-level isolation, no daemon required, ships a
// Rust core with a Node.js binding.
//
// Driver dep is a peer with peerDependenciesMeta.optional — caller installs:
//   pnpm add @boxlite-ai/boxlite
//
// Lazy-create: BoxLite's box is created on first exec/readFile/writeFile via
// the shared LazySandboxLifecycle FSM, so any configuration that needs to land
// BEFORE creation (volumes, image, env) must be collected via setEnvVars /
// mountMemoryStore / ctor opts while in `idle`. Once creation starts (`creating`
// or `ready`), mutating ops that affect ctor opts throw; once `destroy()` is
// called, all operations fail closed.

import {
  DEFAULT_WORKSPACE_ROOT,
  LazySandboxLifecycle,
  PLATFORM_ROOT,
  SandboxGoneError,
  ensureWritableDirsCommand,
  workspaceRootFromProbe,
  type FullHarnessSandboxPort,
  type ProcessHandle,
  type SandboxCheckpointHandle,
  type SandboxCheckpointKind,
  type SandboxDuplexProcess,
  type SandboxDuplexProcessSpec,
  type SandboxManagedProcessHandle,
  type SandboxManagedProcessSpec,
  type SandboxRuntimeCapabilities,
  type SandboxRuntimeHandle,
  type SandboxRuntimeStatus,
  type SandboxSessionOutputMountPort,
} from "@open-managed-agents/sandbox";
import { startManagedProcessViaDuplex } from "@open-managed-agents/sandbox-port-kit/managed-process";
import { promises as fs, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { getLogger } from "@open-managed-agents/observability";

export const LITEBOX_PROVIDER = "litebox";
export const LITEBOX_DEFAULT_IMAGE = "node:22-bookworm";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const moduleLogger = getLogger("litebox-sandbox");

export interface LiteBoxStreamStdin {
  write(data: Buffer): Promise<void>;
  close(): Promise<void>;
}

export interface LiteBoxStreamOutput {
  next(): Promise<string | null>;
}

export interface LiteBoxStreamExecution {
  stdin(): Promise<LiteBoxStreamStdin>;
  stdout(): Promise<LiteBoxStreamOutput>;
  stderr(): Promise<LiteBoxStreamOutput>;
  wait(): Promise<{ exitCode: number; errorMessage?: string }>;
  kill(): Promise<void>;
  signal?(signal: number): Promise<void>;
}

export interface LiteBoxBoxInfo {
  id: string;
  name?: string;
  state: { status: string; running: boolean };
}

export interface LiteBoxNativeBox {
  readonly id: string;
  readonly name: string | null;
  info(): Promise<LiteBoxBoxInfo>;
  exec(
    command: string,
    args?: string[] | null,
    env?: Array<[string, string]> | null,
    tty?: boolean | null,
    user?: string | null,
    timeoutSecs?: number | null,
    workingDir?: string | null,
  ): Promise<LiteBoxStreamExecution>;
  start(): Promise<void>;
  stop(): Promise<void>;
  copyIn(hostPath: string, containerDest: string, options?: unknown): Promise<void>;
  copyOut(containerSrc: string, hostDest: string, options?: unknown): Promise<void>;
}

export interface LiteBoxRuntimeClient {
  create(options: Record<string, unknown>, name?: string | null): Promise<LiteBoxNativeBox>;
  get(idOrName: string): Promise<LiteBoxNativeBox | null>;
  remove(idOrName: string, force?: boolean | null): Promise<void>;
  close?(): void;
}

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
  /** Pre-created native BoxLite handle (used by the Sandbox SDK v2 adapter). */
  native?: {
    box: LiteBoxNativeBox;
    client: LiteBoxRuntimeClient;
  };
  /** Resolved workspace root (ADR 0016). Probed on create/attach when omitted. */
  workspaceRoot?: string;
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
  _ensureBox?(): Promise<LiteBoxNativeBox>;
}

async function collectOutput(stream: LiteBoxStreamOutput): Promise<string> {
  let out = "";
  for (;;) {
    const next = await stream.next();
    if (next === null) return out;
    out += next;
  }
}

function readableStreamFromBoxOutput(source: Promise<LiteBoxStreamOutput>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const output = await source;
        for (;;) {
          const chunk = await output.next();
          if (chunk === null) break;
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

function wrapNativeBox(box: LiteBoxNativeBox, client: LiteBoxRuntimeClient): LiteBoxInstance {
  return {
    async exec(cmd, args, env, options) {
      const envArray = env ? Object.entries(env).map(([k, v]) => [k, v] as [string, string]) : null;
      const execution = await box.exec(
        cmd,
        args,
        envArray,
        false,
        options?.user ?? null,
        options?.timeoutSecs ?? null,
        options?.cwd ?? null,
      );
      const [stdout, stderr, result] = await Promise.all([
        execution.stdout().then(collectOutput),
        execution.stderr().then(collectOutput),
        execution.wait(),
      ]);
      return { exitCode: result.exitCode, stdout, stderr };
    },
    copyIn: (hostPath, containerDest, options) => box.copyIn(hostPath, containerDest, options),
    copyOut: (containerSrc, hostDest, options) => box.copyOut(containerSrc, hostDest, options),
    stop: () => client.remove(box.id, true),
  };
}

export class LiteBoxSandbox implements FullHarnessSandboxPort, SandboxSessionOutputMountPort {
  private envVars: Record<string, string> = {};
  private commandSecrets: Array<{ prefix: string; secrets: Record<string, string> }> = [];
  private volumes: Array<{ hostPath: string; guestPath: string; readOnly?: boolean }> = [];
  private readonly lifecycle: LazySandboxLifecycle<LiteBoxInstance>;
  private readonly fallbackId: string;
  private workspaceRoot: string;
  private workspaceRootResolved: boolean;
  private outputsMount: { tenantId: string; sessionId: string } | null = null;
  private logger: NonNullable<LiteBoxSandboxOptions["logger"]>;
  private tmpRoot: string;

  constructor(private opts: LiteBoxSandboxOptions = {}) {
    this.fallbackId = opts.native?.box.id ?? opts.name ?? randomUUID();
    this.workspaceRoot = opts.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
    this.workspaceRootResolved = opts.workspaceRoot !== undefined;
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
      create: () => (opts.native ? Promise.resolve(wrapNativeBox(opts.native.box, opts.native.client)) : this.createBox()),
      destroy: (box) => this.stopBox(box),
      cleanup: async () => {
        this.outputsMount = null;
        this.volumes = [];
        await removeBestEffort(this.tmpRoot, true);
      },
    });
  }

  // ── Runtime Port ─────────────────────────────────────────────────────────

  runtimeHandle(): SandboxRuntimeHandle {
    return { provider: LITEBOX_PROVIDER, runtimeId: this.fallbackId };
  }

  runtimeCapabilities(): SandboxRuntimeCapabilities {
    return {
      lease: false,
      suspend: this.opts.native ? ["filesystem"] : [],
      checkpoint: [],
    };
  }

  async status(): Promise<SandboxRuntimeStatus> {
    if (this.lifecycle.phase === "destroyed" || this.lifecycle.phase === "destroying") return "stopped";
    if (this.opts.native) {
      const info = await this.opts.native.box.info();
      if (info.state.running) return "running";
      return /stop|exit/iu.test(info.state.status) ? "suspended" : "unknown";
    }
    return this.lifecycle.phase === "ready" ? "running" : "unknown";
  }

  async renewLease(): Promise<void> {
    if (await this.status() === "stopped") {
      throw new SandboxGoneError("LiteBox sandbox is stopped");
    }
  }

  async suspend({ kind }: { kind: SandboxCheckpointKind }): Promise<SandboxCheckpointHandle> {
    this.lifecycle.assertNotDestroyed();
    if (!this.opts.native) {
      throw new Error("LiteBox SimpleBox runtime does not support suspension");
    }
    if (kind !== "filesystem") {
      throw new Error("LiteBox retained runtime supports filesystem suspension only");
    }
    await this.opts.native.box.stop();
    return {
      provider: LITEBOX_PROVIDER,
      checkpointId: this.fallbackId,
      sourceRuntimeId: this.fallbackId,
      kind: "filesystem",
      scope: "runtime",
    };
  }

  async resume(checkpoint: SandboxCheckpointHandle): Promise<void> {
    this.lifecycle.assertNotDestroyed();
    if (
      !this.opts.native
      || checkpoint.provider !== LITEBOX_PROVIDER
      || checkpoint.scope !== "runtime"
      || checkpoint.sourceRuntimeId !== this.fallbackId
    ) {
      throw new Error("LiteBox runtime can only resume its own retained checkpoint");
    }
    await this.opts.native.box.start();
  }

  async checkpoint(): Promise<SandboxCheckpointHandle> {
    throw new Error("LiteBox embedded runtime does not support portable workspace checkpoints");
  }

  // ── Sandbox Port ─────────────────────────────────────────────────────────

  async resolveWorkspaceRoot(): Promise<string> {
    if (!this.workspaceRootResolved && !this.opts.native) {
      await this.ensureBox();
    }
    return this.workspaceRoot;
  }

  /** Probe WORKDIR without an explicit cwd (ADR 0016). */
  async probeWorkspaceRoot(): Promise<string> {
    const probe = await this.execRaw("pwd", { cwd: null, timeoutMs: 30_000 });
    if (probe.exitCode !== 0) {
      throw new Error(`LiteBoxSandbox could not resolve the working directory: ${probe.stderr || probe.stdout}`);
    }
    const resolved = workspaceRootFromProbe(probe.stdout);
    this.workspaceRoot = resolved;
    this.workspaceRootResolved = true;
    return resolved;
  }

  /** Probe WORKDIR and ensure workspace root, `/oma`, outputs, and memory dirs exist and are writable. */
  async prepareWorkspace(): Promise<string> {
    const workspaceRoot = await this.probeWorkspaceRoot();
    const dirs = [...new Set([workspaceRoot, PLATFORM_ROOT, "/mnt/session/outputs", "/mnt/memory"])];
    const prep = await this.execRaw(ensureWritableDirsCommand(dirs), { cwd: "/", timeoutMs: 30_000 });
    if (prep.exitCode !== 0) {
      throw new Error(`LiteBoxSandbox could not prepare directories: ${prep.stderr || prep.stdout}`);
    }
    return workspaceRoot;
  }

  async execRaw(
    command: string,
    options: { stdin?: string; timeoutMs?: number; cwd?: string | null } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const box = await this.ensureBox();
    const env = this.buildEnv(command);
    const timeoutMs = options.timeoutMs ?? this.opts.defaultTimeoutMs ?? 120_000;
    const wireCommand = options.stdin === undefined
      ? command
      : `printf '%s' '${Buffer.from(options.stdin, "utf8").toString("base64")}' | base64 -d | /bin/sh -c '${command.replaceAll("'", "'\\''")}'`;
    const cwd = options.cwd === null ? undefined : (options.cwd ?? this.workspaceRoot);
    const r = await box.exec("sh", ["-c", wireCommand], env, {
      ...(cwd === undefined ? {} : { cwd }),
      timeoutSecs: Math.max(1, Math.ceil(timeoutMs / 1000)),
    });
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }

  async exec(command: string, timeout?: number): Promise<string> {
    const box = await this.ensureBox();
    const env = this.buildEnv(command);
    const timeoutMs = timeout ?? this.opts.defaultTimeoutMs ?? 120_000;
    try {
      const r = await box.exec("sh", ["-c", command], env, {
        cwd: this.workspaceRoot,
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

  async spawnDuplexProcess(spec: SandboxDuplexProcessSpec): Promise<SandboxDuplexProcess> {
    const box = await this.ensureBox();
    const nativeBox = this.opts.native?.box ?? (typeof box._ensureBox === "function" ? await box._ensureBox() : undefined);
    if (nativeBox === undefined) {
      throw new Error("LiteBoxSandbox.spawnDuplexProcess requires a BoxLite native box with streaming exec");
    }
    const mergedEnv: Record<string, string> = this.buildEnv(spec.command);
    const unset: string[] = [];
    for (const [key, value] of Object.entries(spec.env ?? {})) {
      if (!ENV_NAME.test(key)) throw new TypeError(`Invalid environment variable name: ${JSON.stringify(key)}`);
      if (value === undefined) {
        delete mergedEnv[key];
        unset.push(key);
      } else {
        mergedEnv[key] = value;
      }
    }
    const command = unset.length > 0 ? "/usr/bin/env" : spec.command;
    const args = unset.length > 0
      ? [...unset.flatMap((name) => ["-u", name]), "--", spec.command, ...(spec.args ?? [])]
      : [...(spec.args ?? [])];
    const envPairs = Object.entries(mergedEnv).map(([k, v]) => [k, v] as [string, string]);
    const execution = await nativeBox.exec(
      command,
      args,
      envPairs,
      false,
      null,
      null,
      spec.cwd ?? this.workspaceRoot,
    );
    const stdinHandle = execution.stdin();
    let requestedSignal: "SIGTERM" | "SIGKILL" | null = null;
    const exited = execution.wait().then((result) => (
      requestedSignal !== null
        ? { code: null, signal: requestedSignal }
        : { code: result.exitCode, signal: null }
    ));
    return {
      stdin: new WritableStream<Uint8Array>({
        async write(chunk) {
          await (await stdinHandle).write(Buffer.from(chunk));
        },
        async close() {
          await (await stdinHandle).close();
        },
        async abort() {
          requestedSignal ??= "SIGKILL";
          await execution.kill();
        },
      }),
      stdout: readableStreamFromBoxOutput(execution.stdout()),
      stderr: readableStreamFromBoxOutput(execution.stderr()),
      exited,
      async kill(signal = "SIGTERM") {
        requestedSignal ??= signal;
        if (signal === "SIGTERM" && execution.signal !== undefined) {
          await execution.signal(15);
          return;
        }
        await execution.kill();
      },
      confirmSandboxGone: async () => (await this.status()) === "stopped",
    };
  }

  async startManagedProcess(spec: SandboxManagedProcessSpec): Promise<SandboxManagedProcessHandle> {
    this.lifecycle.assertNotDestroyed();
    return startManagedProcessViaDuplex(this, spec, { idPrefix: LITEBOX_PROVIDER, defaultCwd: await this.resolveWorkspaceRoot() });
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
    // Computed at runtime so bundlers (esbuild for the Vercel Function) cannot
    // resolve it and pull the optional SDK into their output.
    const boxliteSdkPackage = ["@boxlite-ai", "boxlite"].join("/");
    const mod = (await import(
      /* @vite-ignore */ boxliteSdkPackage,
    ).catch((err) => {
      throw new Error(
        `LiteBoxSandbox: failed to load '@boxlite-ai/boxlite' — ` +
        `pnpm add @boxlite-ai/boxlite (cause: ${String(err)})`,
      );
    })) as LiteBoxModule;
    this.logger.log(`creating box (image=${this.opts.image ?? LITEBOX_DEFAULT_IMAGE})`);
    // The default jailer wraps the VM in bwrap, which cannot mount /proc when
    // BoxLite itself runs inside a Docker container (unprivileged user ns does
    // not own the PID ns -> EPERM, "The VM failed to start"). LITEBOX_JAILER=0
    // opts out of the jailer; the micro-VM kernel boundary remains active.
    const jailerEnabled = !("0" === process.env.LITEBOX_JAILER || "false" === String(process.env.LITEBOX_JAILER).toLowerCase());
    const box = new mod.SimpleBox({
      image: this.opts.image ?? LITEBOX_DEFAULT_IMAGE,
      memoryMib: this.opts.memoryMib,
      cpus: this.opts.cpus,
      name: this.opts.name,
      volumes: [...this.volumes],
      network: { mode: "enabled" },
      ...(jailerEnabled ? {} : { security: { jailerEnabled: false } }),
    });
    try {
      const probe = await box.exec("sh", ["-c", "pwd"]);
      if (probe.exitCode !== 0) {
        throw new Error(
          `LiteBoxSandbox could not resolve the working directory: ${probe.stderr || probe.stdout}`,
        );
      }
      const workspaceRoot = workspaceRootFromProbe(probe.stdout);
      const dirs = [...new Set([workspaceRoot, PLATFORM_ROOT, "/mnt/session/outputs", "/mnt/memory"])];
      const workspace = await box.exec("sh", ["-c", ensureWritableDirsCommand(dirs)], undefined, { cwd: "/" });
      if (workspace.exitCode !== 0) {
        throw new Error(
          `LiteBoxSandbox could not initialize workspace directories: ${workspace.stderr || workspace.stdout}`,
        );
      }
      this.workspaceRoot = workspaceRoot;
      this.workspaceRootResolved = true;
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
    return `${this.workspaceRoot}/${p}`;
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
