// Daytona SaaS implementation of SandboxExecutor and FullHarnessSandboxPort.
//
// Each session gets its own Daytona Sandbox (a managed Linux VM with
// FileSystem + Process APIs). Lazy-created on first use because sandbox
// boot is ~5–10s and the harness's first call is usually a real exec —
// we don't want to pay the latency before we know we need it.
//
// Driver dep is a peer with peerDependenciesMeta.optional so this package
// compiles + runs without `@daytonaio/sdk` installed. Self-host deploys that
// want this adapter install it: `pnpm add @daytonaio/sdk`.
//
// Auth: pass apiKey in opts OR set DAYTONA_API_KEY in process.env.
//
// Memory store mount via s3fs: when MEMORY_S3_* env vars are set, we
// install s3fs-fuse on first sandbox creation and mount the bucket at
// /mnt/_oma_storage. mountMemoryStore({storeName, storeId}) then symlinks
// /mnt/memory/<storeName> → /mnt/_oma_storage/<storeId>/. Without those
// env vars, mountMemoryStore throws (remote sandboxes can't bind a host
// dir; s3 is the only path).
//
// SECURITY: Daytona runs each sandbox in an isolated VM so this is the
// safer choice for production / untrusted agents vs LocalSubprocessSandbox.

import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type {
  FullHarnessSandboxPort,
  ProcessHandle,
  SandboxCheckpointHandle,
  SandboxCheckpointKind,
  SandboxDuplexProcess,
  SandboxDuplexProcessSpec,
  SandboxExecutor,
  SandboxManagedProcessHandle,
  SandboxManagedProcessSpec,
  SandboxRuntimeCapabilities,
  SandboxRuntimeHandle,
  SandboxRuntimeStatus,
} from "@open-managed-agents/sandbox";
import {
  DEFAULT_WORKSPACE_ROOT,
  LazySandboxLifecycle,
  PLATFORM_ROOT,
  SandboxGoneError,
  ensureWritableDirsCommand,
  readS3MemoryBucket,
  workspaceRootFromProbe,
} from "@open-managed-agents/sandbox";
import { startManagedProcessViaDuplex } from "@open-managed-agents/sandbox-port-kit";
import { getLogger } from "@open-managed-agents/observability";

const moduleLogger = getLogger("daytona-sandbox");
void moduleLogger;

export const DAYTONA_PROVIDER = "daytona";
export const DAYTONA_DEFAULT_IMAGE = "node:22-slim";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface DaytonaConnectionOptions {
  /** Daytona API key. Falls back to DAYTONA_API_KEY env var. */
  apiKey?: string;
  /** Daytona API URL (when self-hosting). Falls back to DAYTONA_API_URL. */
  apiUrl?: string;
  /** Container image to run. Default: `node:22-slim`. */
  image?: string;
  /** Default per-call timeout (ms). Per-call timeout overrides this. */
  defaultTimeoutMs?: number;
  /** Poll interval (ms) while awaiting session command exit after log stream ends. */
  sessionPollIntervalMs?: number;
  /** Optional s3 bucket config for memory store mounts. */
  memoryBucket?: {
    endpoint: string;
    accessKey: string;
    secretKey: string;
    bucketName: string;
  };
}

export interface DaytonaSandboxOptions extends DaytonaConnectionOptions {
  /** Per-session identifier — used as the Sandbox label so existing
   *  sandboxes can be looked up after a process restart. */
  sessionId: string;
  /** Logger for debug/warn output. */
  logger?: { warn: (msg: string, ctx?: unknown) => void; log: (msg: string) => void };
  /** Optional pre-constructed Daytona SDK client (e.g. for dependency injection
   *  in tests). When provided, skips dynamic import of `@daytonaio/sdk`. */
  client?: DaytonaClient;
  /** Pre-acquired client + sandbox handle (used by the v2 adapter). */
  existingHandle?: DaytonaSandboxHandle;
  /** Resolved workspace root (ADR 0016). Probed on create/attach when omitted. */
  workspaceRoot?: string;
}

// Minimal structural types so this file compiles without `@daytonaio/sdk`
// installed. The actual driver is dynamic-imported inside loadDaytonaClient.
export interface DaytonaExecuteResponse {
  exitCode: number;
  result: string;
  artifacts?: { stdout?: string; stderr?: string };
}

export interface DaytonaSessionCommand {
  id: string;
  command: string;
  exitCode?: number;
}

export interface DaytonaProcess {
  executeCommand(
    command: string,
    cwd?: string,
    env?: Record<string, string>,
    timeout?: number,
  ): Promise<DaytonaExecuteResponse>;
  createSession?(sessionId: string): Promise<void>;
  executeSessionCommand?(
    sessionId: string,
    request: { command: string; runAsync: true; suppressInputEcho: true },
    timeout?: number,
  ): Promise<{ cmdId: string }>;
  getSessionCommandLogs?(
    sessionId: string,
    commandId: string,
    onStdout: (chunk: string) => void,
    onStderr: (chunk: string) => void,
  ): Promise<void>;
  getSessionCommand?(sessionId: string, commandId: string): Promise<DaytonaSessionCommand>;
  sendSessionCommandInput?(sessionId: string, commandId: string, data: string): Promise<void>;
  deleteSession?(sessionId: string): Promise<void>;
}

export interface DaytonaFileSystem {
  uploadFile(file: Buffer, remotePath: string, timeout?: number): Promise<void>;
  downloadFile(remotePath: string, timeout?: number): Promise<Buffer>;
  createFolder(path: string, mode: string): Promise<void>;
}

export interface DaytonaSandboxInstance {
  id: string;
  name?: string;
  state?: string;
  labels?: Record<string, string>;
  createdAt?: string | Date;
  process: DaytonaProcess;
  fs: DaytonaFileSystem;
  refreshData?(): Promise<void>;
  refreshActivity?(): Promise<void>;
  start?(timeout?: number): Promise<void>;
  stop?(timeout?: number): Promise<void>;
}

export interface DaytonaClient {
  create(params: {
    image?: string;
    labels?: Record<string, string>;
    envVars?: Record<string, string>;
  }): Promise<DaytonaSandboxInstance>;
  delete(sandbox: DaytonaSandboxInstance, timeout?: number): Promise<void>;
  get?(idOrName: string): Promise<DaytonaSandboxInstance>;
  list?(
    labels?: Record<string, string>,
  ): Promise<DaytonaSandboxInstance[] | { items: DaytonaSandboxInstance[] }>;
}

export interface DaytonaSandboxHandle {
  readonly client: DaytonaClient;
  readonly sandbox: DaytonaSandboxInstance;
}

/** Extracts an HTTP status code from a Daytona SDK error, when present. */
export function daytonaErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as {
    statusCode?: unknown;
    status?: unknown;
    response?: { status?: unknown };
  };
  if (typeof candidate.statusCode === "number") return candidate.statusCode;
  if (typeof candidate.status === "number") return candidate.status;
  if (typeof candidate.response?.status === "number") return candidate.response.status;
  return undefined;
}

/** True when a Daytona SDK error reports that a resource no longer exists. */
export function isDaytonaNotFound(error: unknown): boolean {
  return daytonaErrorStatus(error) === 404
    || (error instanceof Error && error.name === "DaytonaNotFoundError");
}

/** Reads Daytona connection options from environment variables. */
export function optionsFromEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): DaytonaConnectionOptions {
  const apiKey = env.DAYTONA_API_KEY?.trim();
  if (!apiKey) {
    throw new TypeError("SANDBOX_PROVIDER=daytona requires DAYTONA_API_KEY");
  }
  const apiUrl = env.DAYTONA_API_URL?.trim();
  const image = env.SANDBOX_IMAGE?.trim();
  const memoryBucket = readS3MemoryBucket(env);
  return {
    apiKey,
    ...(apiUrl ? { apiUrl } : {}),
    ...(image ? { image } : {}),
    ...(memoryBucket ? { memoryBucket } : {}),
  };
}

/** Dynamically loads `@daytonaio/sdk` and constructs a Daytona client. */
export async function loadDaytonaClient(options: {
  apiKey?: string;
  apiUrl?: string;
  client?: DaytonaClient;
}): Promise<DaytonaClient> {
  if (options.client) return options.client;
  const apiKey = options.apiKey ?? process.env.DAYTONA_API_KEY;
  if (!apiKey) {
    throw new Error(
      "DaytonaSandbox: apiKey not provided and DAYTONA_API_KEY env var not set",
    );
  }
  type DaytonaModule = {
    Daytona: new (config: { apiKey: string; apiUrl?: string }) => DaytonaClient;
  };
  // Computed at runtime so bundlers (esbuild for the Vercel Function) cannot
  // resolve it and pull the optional SDK into their output.
  const daytonaSdkPackage = ["@daytonaio", "sdk"].join("/");
  const mod = (await import(
    /* @vite-ignore */ daytonaSdkPackage,
  ).catch((err) => {
    throw new Error(
      `DaytonaSandbox: failed to load '@daytonaio/sdk' — ` +
      `pnpm add @daytonaio/sdk (cause: ${String(err)})`,
    );
  })) as DaytonaModule;
  return new mod.Daytona({
    apiKey,
    apiUrl: options.apiUrl ?? process.env.DAYTONA_API_URL,
  });
}

/** Probe the image/container working directory without an explicit cwd (ADR 0016). */
export async function probeDaytonaWorkspaceRoot(sandbox: DaytonaSandboxInstance): Promise<string> {
  const probe = await sandbox.process.executeCommand("pwd", undefined, undefined, 30);
  if (probe.exitCode !== 0) {
    throw new Error(`Daytona could not resolve the working directory (exit ${probe.exitCode}): ${probe.artifacts?.stderr ?? probe.result}`);
  }
  const observed = probe.artifacts?.stdout ?? probe.result ?? "";
  return workspaceRootFromProbe(observed);
}

/** Probe WORKDIR and ensure workspace root, `/oma`, outputs, and memory roots are writable. */
export async function prepareDaytonaWorkspace(sandbox: DaytonaSandboxInstance): Promise<string> {
  const workspaceRoot = await probeDaytonaWorkspaceRoot(sandbox);
  const dirs = [...new Set([workspaceRoot, PLATFORM_ROOT, "/mnt/session/outputs", "/mnt/memory"])];
  const prep = await sandbox.process.executeCommand(ensureWritableDirsCommand(dirs), undefined, undefined, 30);
  if (prep.exitCode !== 0) {
    throw new Error(`Daytona could not prepare directories (exit ${prep.exitCode}): ${prep.artifacts?.stderr ?? prep.result}`);
  }
  return workspaceRoot;
}

export class DaytonaSandbox implements SandboxExecutor, FullHarnessSandboxPort {
  private envVars: Record<string, string> = {};
  private commandSecrets: Array<{ prefix: string; secrets: Record<string, string> }> = [];
  private readonly lifecycle: LazySandboxLifecycle<DaytonaSandboxHandle>;
  private currentHandle: DaytonaSandboxHandle | undefined;
  private workspaceRoot: string;
  private workspaceRootResolved: boolean;
  private logger: NonNullable<DaytonaSandboxOptions["logger"]>;

  constructor(private opts: DaytonaSandboxOptions) {
    this.logger = opts.logger ?? {
      warn: (msg, ctx) => console.warn(`[daytona-sandbox] ${msg}`, ctx ?? ""),
      log: (msg) => console.log(`[daytona-sandbox] ${msg}`),
    };
    this.currentHandle = opts.existingHandle;
    this.workspaceRoot = opts.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
    this.workspaceRootResolved = opts.workspaceRoot !== undefined;
    this.lifecycle = new LazySandboxLifecycle<DaytonaSandboxHandle>({
      name: "DaytonaSandbox",
      create: () => (this.currentHandle ? Promise.resolve(this.currentHandle) : this.createSandbox()),
      destroy: ({ client, sandbox }) => this.deleteSandbox(client, sandbox),
      cleanup: () => {
        this.memoryBucketMounted = false;
        this.currentHandle = undefined;
      },
    });
  }

  async resolveWorkspaceRoot(): Promise<string> {
    if (!this.workspaceRootResolved && !this.currentHandle) {
      await this.ensureSandbox();
    }
    return this.workspaceRoot;
  }

  get id(): string {
    return this.currentHandle?.sandbox.id ?? this.opts.sessionId;
  }

  // ── SandboxRuntimePort ───────────────────────────────────────────────

  runtimeHandle(): SandboxRuntimeHandle {
    return { provider: DAYTONA_PROVIDER, runtimeId: this.id };
  }

  runtimeCapabilities(): SandboxRuntimeCapabilities {
    return { lease: true, suspend: ["filesystem"], checkpoint: [] };
  }

  async status(): Promise<SandboxRuntimeStatus> {
    if (this.lifecycle.phase === "destroyed" || this.lifecycle.phase === "destroying") return "stopped";
    if (!this.currentHandle) return "unknown";
    const { sandbox } = this.currentHandle;
    if (sandbox.refreshData) {
      try {
        await sandbox.refreshData();
      } catch (err) {
        if (isDaytonaNotFound(err)) return "stopped";
        throw err;
      }
    }
    switch (sandbox.state) {
      case undefined:
      case "started":
      case "running":
        return "running";
      case "stopped":
      case "paused":
      case "archived":
        return "suspended";
      case "destroyed":
      case "destroying":
        return "stopped";
      default:
        return "unknown";
    }
  }

  async renewLease(): Promise<void> {
    const sb = await this.ensureSandbox();
    if (sb.refreshActivity) {
      try {
        await sb.refreshActivity();
        return;
      } catch (err) {
        if (isDaytonaNotFound(err)) throw new SandboxGoneError(`Daytona sandbox ${sb.id} is gone`, { cause: err });
        throw err;
      }
    }
    if ((await this.status()) === "stopped") {
      throw new SandboxGoneError(`Daytona sandbox ${sb.id} is stopped`);
    }
  }

  async suspend({ kind }: { kind: SandboxCheckpointKind }): Promise<SandboxCheckpointHandle> {
    if (kind !== "filesystem") {
      throw new Error("DaytonaSandbox supports filesystem suspension only");
    }
    const sb = await this.ensureSandbox();
    if (!sb.stop) {
      throw new Error("Daytona SDK sandbox instance does not expose stop()");
    }
    try {
      await sb.stop(300);
    } catch (err) {
      if (isDaytonaNotFound(err)) throw new SandboxGoneError(`Daytona sandbox ${sb.id} is gone`, { cause: err });
      throw err;
    }
    return {
      provider: DAYTONA_PROVIDER,
      checkpointId: sb.id,
      sourceRuntimeId: sb.id,
      kind: "filesystem",
      scope: "runtime",
    };
  }

  async resume(checkpoint: SandboxCheckpointHandle): Promise<void> {
    const sb = await this.ensureSandbox();
    if (
      checkpoint.provider !== DAYTONA_PROVIDER
      || checkpoint.scope !== "runtime"
      || checkpoint.sourceRuntimeId !== sb.id
    ) {
      throw new Error("DaytonaSandbox can only resume its own retained checkpoint");
    }
    if (!sb.start) {
      throw new Error("Daytona SDK sandbox instance does not expose start()");
    }
    try {
      await sb.start(300);
    } catch (err) {
      if (isDaytonaNotFound(err)) throw new SandboxGoneError(`Daytona sandbox ${sb.id} is gone`, { cause: err });
      throw err;
    }
  }

  async checkpoint(): Promise<SandboxCheckpointHandle> {
    throw new Error("DaytonaSandbox does not take live portable checkpoints");
  }

  // ── Core SandboxPort & Process Ports ─────────────────────────────────

  async execRaw(
    command: string,
    options: { stdin?: string; timeoutMs?: number } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const sb = await this.ensureSandbox();
    const env = this.buildEnv(command);
    const timeoutMs = options.timeoutMs ?? this.opts.defaultTimeoutMs ?? 120_000;
    const wireCommand = options.stdin === undefined
      ? command
      : `printf '%s' '${Buffer.from(options.stdin, "utf8").toString("base64")}' | base64 -d | /bin/sh -c ${shellEscape(command)}`;
    const r = await sb.process.executeCommand(
      wireCommand,
      this.workspaceRoot,
      env,
      Math.max(1, Math.ceil(timeoutMs / 1000)),
    );
    return {
      exitCode: r.exitCode,
      stdout: r.artifacts?.stdout ?? r.result,
      stderr: r.artifacts?.stderr ?? "",
    };
  }

  async exec(command: string, timeout?: number): Promise<string> {
    const sb = await this.ensureSandbox();
    const env = this.buildEnv(command);
    const timeoutMs = timeout ?? this.opts.defaultTimeoutMs ?? 120_000;
    try {
      // Daytona's executeCommand timeout is in seconds; round up to the
      // nearest second so a 100ms timeout doesn't degenerate to 0.
      const r = await sb.process.executeCommand(
        command,
        this.workspaceRoot,
        env,
        Math.max(1, Math.ceil(timeoutMs / 1000)),
      );
      const stdout = r.artifacts?.stdout ?? "";
      const stderr = r.artifacts?.stderr ?? "";
      // Match @cloudflare/sandbox + LocalSubprocess: combined output, exit
      // suffix on non-zero. The harness's bash tool parser keys off this.
      const separator = stdout.length > 0 && !stdout.endsWith("\n") ? "\n" : "";
      const combined =
        (stdout + (stderr ? `${separator}${stderr}` : "")).replace(/\s+$/, "") +
        (r.exitCode !== 0 ? `\n[exit ${r.exitCode}]` : "");
      return combined;
    } catch (err) {
      return `[error: ${(err as Error).message}]`;
    }
  }

  async startProcess(command: string): Promise<ProcessHandle | null> {
    // Legacy v1 hook kept intact for existing callers. New ACP and Work paths
    // use `spawnDuplexProcess` and `startManagedProcess`.
    void command;
    return null;
  }

  async spawnDuplexProcess(spec: SandboxDuplexProcessSpec): Promise<SandboxDuplexProcess> {
    const sb = await this.ensureSandbox();
    const proc = sb.process;
    if (
      !proc.createSession
      || !proc.executeSessionCommand
      || !proc.getSessionCommandLogs
      || !proc.getSessionCommand
      || !proc.sendSessionCommandInput
      || !proc.deleteSession
    ) {
      throw new Error("Daytona SDK does not expose session process APIs required for duplex stdio");
    }

    const { createSession, executeSessionCommand, getSessionCommandLogs, getSessionCommand, sendSessionCommandInput, deleteSession } = {
      createSession: proc.createSession.bind(proc),
      executeSessionCommand: proc.executeSessionCommand.bind(proc),
      getSessionCommandLogs: proc.getSessionCommandLogs.bind(proc),
      getSessionCommand: proc.getSessionCommand.bind(proc),
      sendSessionCommandInput: proc.sendSessionCommandInput.bind(proc),
      deleteSession: proc.deleteSession.bind(proc),
    };

    const cmdLine = this.buildDuplexCommandLine(spec);
    const sessionId = `oma-${randomUUID()}`;
    await createSession(sessionId);

    let started: { cmdId: string };
    try {
      started = await executeSessionCommand(sessionId, {
        command: cmdLine,
        runAsync: true,
        suppressInputEcho: true,
      });
    } catch (err) {
      await deleteSession(sessionId).catch(() => undefined);
      throw err;
    }

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    let stderrController!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) { stdoutController = controller; },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) { stderrController = controller; },
    });

    const enqueueSafe = (controller: ReadableStreamDefaultController<Uint8Array>, text: string) => {
      try {
        controller.enqueue(encoder.encode(text));
      } catch {
        // Consumer cancelled or stream already closed.
      }
    };
    const closeSafe = (controller: ReadableStreamDefaultController<Uint8Array>) => {
      try {
        controller.close();
      } catch {
        // Consumer cancelled or stream already closed.
      }
    };

    let killed: "SIGTERM" | "SIGKILL" | null = null;
    const pollMs = this.opts.sessionPollIntervalMs ?? 50;

    const logs = getSessionCommandLogs(
      sessionId,
      started.cmdId,
      (chunk) => enqueueSafe(stdoutController, chunk),
      (chunk) => enqueueSafe(stderrController, chunk),
    );

    const terminateSession = async (signal: "SIGTERM" | "SIGKILL") => {
      if (killed !== null) return;
      killed = signal;
      await deleteSession(sessionId).catch(() => undefined);
    };

    const exited = (async (): Promise<{ code: number | null; signal: string | null }> => {
      try {
        await logs;
        for (;;) {
          if (killed !== null) return { code: null, signal: killed };
          const command = await getSessionCommand(sessionId, started.cmdId);
          if (command.exitCode !== undefined) {
            return killed !== null
              ? { code: null, signal: killed }
              : { code: command.exitCode, signal: null };
          }
          await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
      } catch (err) {
        if (killed !== null) return { code: null, signal: killed };
        throw err;
      } finally {
        await deleteSession(sessionId).catch(() => undefined);
        closeSafe(stdoutController);
        closeSafe(stderrController);
      }
    })();

    return {
      stdin: new WritableStream<Uint8Array>({
        async write(chunk) {
          await sendSessionCommandInput(
            sessionId,
            started.cmdId,
            decoder.decode(chunk, { stream: true }),
          );
        },
        async close() {
          const trailing = decoder.decode();
          if (trailing !== "") {
            await sendSessionCommandInput(sessionId, started.cmdId, trailing);
          }
        },
        async abort() {
          await terminateSession("SIGKILL");
        },
      }),
      stdout,
      stderr,
      exited,
      async kill(signal = "SIGTERM") {
        await terminateSession(signal);
      },
      confirmSandboxGone: async () => (await this.status()) === "stopped",
    };
  }

  async startManagedProcess(spec: SandboxManagedProcessSpec): Promise<SandboxManagedProcessHandle> {
    this.lifecycle.assertNotDestroyed();
    return startManagedProcessViaDuplex(this, spec, { idPrefix: DAYTONA_PROVIDER, defaultCwd: await this.resolveWorkspaceRoot() });
  }

  async setEnvVars(envVars: Record<string, string>): Promise<void> {
    this.envVars = { ...this.envVars, ...envVars };
  }

  registerCommandSecrets(commandPrefix: string, secrets: Record<string, string>): void {
    this.commandSecrets.push({ prefix: commandPrefix, secrets });
  }

  async readFile(path: string): Promise<string> {
    const sb = await this.ensureSandbox();
    const buf = await sb.fs.downloadFile(this.normalise(path));
    return buf.toString();
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    const sb = await this.ensureSandbox();
    const buf = await sb.fs.downloadFile(this.normalise(path));
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async writeFile(path: string, content: string): Promise<string> {
    const sb = await this.ensureSandbox();
    const target = this.normalise(path);
    await this.ensureParentDir(sb, target);
    await sb.fs.uploadFile(Buffer.from(content, "utf8"), target);
    return target;
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    const sb = await this.ensureSandbox();
    const target = this.normalise(path);
    await this.ensureParentDir(sb, target);
    await sb.fs.uploadFile(Buffer.from(bytes), target);
    return target;
  }

  async destroy(): Promise<void> {
    await this.lifecycle.destroy();
  }

  async mountMemoryStore(opts: {
    storeName: string;
    storeId: string;
    readOnly: boolean;
  }): Promise<void> {
    this.lifecycle.assertNotDestroyed();
    const cfg = this.opts.memoryBucket;
    if (!cfg) {
      throw new Error(
        "DaytonaSandbox.mountMemoryStore: no memoryBucket config — pass " +
        "memoryBucket: { endpoint, accessKey, secretKey, bucketName } to " +
        "the constructor (or set MEMORY_S3_* env vars in main-node) " +
        "so we can mount via s3fs. Without it, /mnt/memory has nowhere to " +
        "land in a remote sandbox.",
      );
    }
    const sb = await this.ensureSandbox();
    await this.ensureMemoryBucketMounted(sb, cfg);
    const link = `/mnt/memory/${opts.storeName}`;
    const target = `/mnt/_oma_storage/${opts.storeId}`;
    const setup = opts.readOnly
      ? `mkdir -p /mnt/memory && rm -rf ${shellEscape(link)} && ln -s ${shellEscape(target)} ${shellEscape(link)} && chmod -R a-w ${shellEscape(target)} 2>/dev/null || true`
      : `mkdir -p /mnt/memory && rm -rf ${shellEscape(link)} && ln -s ${shellEscape(target)} ${shellEscape(link)}`;
    await sb.process.executeCommand(setup, undefined, undefined, 30);
    this.logger.log(`mounted memory store ${opts.storeName} → ${target} ${opts.readOnly ? "(ro)" : ""}`);
  }

  sessionOutputMountCapabilities(): { durability: "durable" } | null {
    return this.opts.memoryBucket === undefined
      ? null
      : { durability: "durable" };
  }

  async mountSessionOutputs(opts: {
    tenantId: string;
    sessionId: string;
  }): Promise<void> {
    this.lifecycle.assertNotDestroyed();
    const cfg = this.opts.memoryBucket;
    if (!cfg) {
      throw new Error(
        "DaytonaSandbox.mountSessionOutputs: no s3 bucket config — same " +
        "MEMORY_S3_* env vars are reused for outputs (single-bucket layout: " +
        "memory under /<storeId>/, outputs under /session-outputs/<tenant>/<session>/)",
      );
    }
    const sb = await this.ensureSandbox();
    await this.ensureMemoryBucketMounted(sb, cfg);
    const link = `/mnt/session/outputs`;
    const target = `/mnt/_oma_storage/session-outputs/${opts.tenantId}/${opts.sessionId}`;
    await sb.process.executeCommand(
      `mkdir -p /mnt/session && rm -rf ${shellEscape(link)} && ln -s ${shellEscape(target)} ${shellEscape(link)}`,
      undefined,
      undefined,
      30,
    );
    this.logger.log(`mounted session outputs → ${target}`);
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private memoryBucketMounted = false;

  private async ensureSandbox(): Promise<DaytonaSandboxInstance> {
    const handle = await this.lifecycle.ensure();
    this.currentHandle = handle;
    return handle.sandbox;
  }

  private async createSandbox(): Promise<DaytonaSandboxHandle> {
    const client = await loadDaytonaClient(this.opts);
    this.logger.log(`creating sandbox for session ${this.opts.sessionId}`);
    const sandbox = await client.create({
      image: this.opts.image ?? DAYTONA_DEFAULT_IMAGE,
      labels: { "oma-session-id": this.opts.sessionId },
    });
    try {
      this.workspaceRoot = await prepareDaytonaWorkspace(sandbox);
      this.workspaceRootResolved = true;
    } catch (error) {
      await this.deleteSandbox(client, sandbox);
      throw error;
    }
    this.logger.log(`sandbox ${sandbox.id} ready`);
    return { client, sandbox };
  }

  private async deleteSandbox(
    client: DaytonaClient,
    sandbox: DaytonaSandboxInstance,
  ): Promise<void> {
    try {
      await client.delete(sandbox);
    } catch (err) {
      this.logger.warn(`destroy failed: ${(err as Error).message}`);
    }
  }

  private async ensureMemoryBucketMounted(
    sb: DaytonaSandboxInstance,
    cfg: NonNullable<DaytonaSandboxOptions["memoryBucket"]>,
  ): Promise<void> {
    if (this.memoryBucketMounted) return;
    await this.mountMemoryBucketRoot(sb, cfg);
    this.lifecycle.assertNotDestroyed();
    this.memoryBucketMounted = true;
  }

  private async mountMemoryBucketRoot(
    sb: DaytonaSandboxInstance,
    cfg: NonNullable<DaytonaSandboxOptions["memoryBucket"]>,
  ): Promise<void> {
    const setup = [
      "set -e",
      "if ! command -v s3fs >/dev/null 2>&1; then",
      "  apt-get update -qq && apt-get install -y -qq s3fs >/dev/null",
      "fi",
      "mkdir -p /mnt/_oma_storage",
      `cat > /etc/passwd-s3fs <<'EOF'\n${cfg.accessKey}:${cfg.secretKey}\nEOF`,
      "chmod 600 /etc/passwd-s3fs",
      "mountpoint -q /mnt/_oma_storage || " +
        `s3fs ${shellEscape(cfg.bucketName)} /mnt/_oma_storage ` +
        `-o url=${shellEscape(cfg.endpoint)} -o use_path_request_style -o allow_other`,
    ].join(" && ");
    const r = await sb.process.executeCommand(setup, undefined, undefined, 120);
    if (r.exitCode !== 0) {
      throw new Error(
        `Daytona s3fs mount failed (exit=${r.exitCode}): ${r.artifacts?.stderr ?? r.result}`,
      );
    }
    this.logger.log(`s3fs mounted bucket ${cfg.bucketName} at /mnt/_oma_storage`);
  }

  private normalise(p: string): string {
    if (p.startsWith("/")) return p;
    return `${this.workspaceRoot}/${p}`;
  }

  private async ensureParentDir(sb: DaytonaSandboxInstance, filePath: string): Promise<void> {
    const slash = filePath.lastIndexOf("/");
    if (slash <= 0) return;
    const dir = filePath.slice(0, slash);
    try {
      await sb.fs.createFolder(dir, "0755");
    } catch {
      // Already exists or permission denied; let the upload's own error
      // surface if the dir really isn't writable.
    }
  }

  private buildEnv(command: string): Record<string, string> {
    const out: Record<string, string> = { ...this.envVars };
    for (const { prefix, secrets } of this.commandSecrets) {
      if (command.startsWith(prefix)) Object.assign(out, secrets);
    }
    return out;
  }

  private buildDuplexCommandLine(spec: SandboxDuplexProcessSpec): string {
    const mergedEnv: Record<string, string> = this.buildEnv(spec.command);
    const unsetKeys: string[] = [];
    for (const [key, value] of Object.entries(spec.env ?? {})) {
      if (!ENV_NAME_RE.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`);
      }
      if (value === undefined) {
        delete mergedEnv[key];
        unsetKeys.push(key);
      } else {
        mergedEnv[key] = value;
      }
    }
    const envArgs: string[] = [];
    for (const key of unsetKeys) {
      envArgs.push("-u", key);
    }
    for (const [key, value] of Object.entries(mergedEnv)) {
      envArgs.push(`${key}=${value}`);
    }
    const argv = envArgs.length > 0
      ? ["/usr/bin/env", ...envArgs, "--", spec.command, ...(spec.args ?? [])]
      : [spec.command, ...(spec.args ?? [])];
    const invocation = argv.map(shellEscape).join(" ");
    const effectiveCwd = spec.cwd ?? this.workspaceRoot;
    return `cd ${shellEscape(effectiveCwd)} && ${invocation}`;
  }
}

/** Shell-escape an arbitrary string for safe inclusion in a `sh -c` command. */
function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}
