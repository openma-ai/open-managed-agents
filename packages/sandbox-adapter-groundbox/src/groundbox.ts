// Groundbox implementation of the sandbox Port, over the official
// `@groundbox/sdk`.
//
// Each allocation is its own Groundbox sandbox: a Linux VM with its own
// kernel that starts in about a second. Pausing keeps memory and disk, so a
// suspended Session resumes with its processes intact.
//
// The SDK is an optional peer, loaded lazily, so this package compiles and
// runs without it; a deployment that selects SANDBOX_PROVIDER=groundbox
// installs it (`pnpm add -w @groundbox/sdk`, or SANDBOX_PROVIDERS for the
// Docker image).
//
// Auth: GROUNDBOX_API_KEY (a `gbx_` key; `pnpm setup:groundbox` signs in and writes it to .env).

import { randomUUID } from "node:crypto";
import type {
  FullHarnessSandboxPort,
  ProcessHandle,
  SandboxCheckpointHandle,
  SandboxCheckpointKind,
  SandboxDuplexProcess,
  SandboxDuplexProcessSpec,
  SandboxFactory,
  SandboxFactoryContext,
  SandboxFactoryEnv,
  SandboxManagedProcessHandle,
  SandboxManagedProcessSpec,
  SandboxProviderPort,
  SandboxRuntimeCapabilities,
  SandboxRuntimeHandle,
  SandboxRuntimeStatus,
  SandboxSessionOutputMountPort,
} from "@open-managed-agents/sandbox";
import { PLATFORM_ROOT, SandboxGoneError, workspaceRootFromProbe } from "@open-managed-agents/sandbox";
import { startManagedProcessViaDuplex } from "@open-managed-agents/sandbox-port-kit/managed-process";

export const GROUNDBOX_PROVIDER = "groundbox";
const PROVIDER = GROUNDBOX_PROVIDER;
/** The longest a command that is not resumable may run (the API's cap). */
const MAX_EXEC_SECONDS = 3_600;
/** A live stdio process (an ACP harness) may outlive the hour exec cap. */
const DUPLEX_SECONDS = 24 * 3_600;
const RETRY_ATTEMPTS = 4;
const MAX_RETRY_WAIT_MS = 30_000;

// ── SDK surface ────────────────────────────────────────────────────────────
// Structural types for the parts of `@groundbox/sdk` this adapter calls, so
// the package typechecks without the optional peer installed.

type SandboxStatus =
  | "queued" | "starting" | "running" | "pausing" | "paused" | "resuming"
  | "shutting_down" | "shut_down" | "stopping" | "stopped" | "failed";

export interface SdkSandbox {
  id: string;
  status: SandboxStatus;
  error?: string | null;
  metadata?: Record<string, string>;
  created_at?: string;
}

interface CallOptions { idempotencyKey?: string; signal?: AbortSignal }

interface SdkExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  timed_out?: boolean;
}

interface SdkCommand {
  id: string;
  pid?: number | null;
  state: "running" | "exited" | "lost";
  exit_code: number | null;
}

interface SdkCommandOutput {
  stdout: string;
  stderr: string;
  seq: number;
  more: boolean;
}

interface SdkCommandStream {
  write(data: string | Uint8Array): void;
  end(): void;
  kill(): void;
  readonly done: Promise<{ exit_code: number; duration_ms: number; timed_out: boolean }>;
}

interface SdkSnapshot { id: string }

export interface GroundboxClient {
  create_sandbox(spec: Record<string, unknown>, options?: CallOptions): Promise<SdkSandbox>;
  wait_for_sandbox(id: string, wait?: { timeout_s?: number }, options?: CallOptions): Promise<SdkSandbox>;
  get_sandbox(id: string, options?: CallOptions): Promise<SdkSandbox>;
  list_sandboxes(query?: {
    limit?: number;
    cursor?: string;
    live?: boolean;
    metadata?: Record<string, string>;
  }, options?: CallOptions): Promise<{ data: SdkSandbox[]; next_cursor: string | null }>;
  update_sandbox(id: string, change: { timeout_minutes?: number }, options?: CallOptions): Promise<SdkSandbox>;
  set_egress(id: string, rules: { allow_hosts?: string[] | null; deny_hosts?: string[] | null }, options?: CallOptions): Promise<SdkSandbox>;
  delete_sandbox(id: string, options?: CallOptions): Promise<SdkSandbox>;
  pause_sandbox(id: string, options?: CallOptions & { wake_on_request?: boolean }): Promise<SdkSandbox>;
  resume_sandbox(id: string, options?: CallOptions): Promise<SdkSandbox>;
  start_sandbox(id: string, options?: CallOptions): Promise<SdkSandbox>;
  run_command(id: string, cmd: string | readonly string[], options?: {
    cwd?: string; env?: Record<string, string>; timeout_s?: number; signal?: AbortSignal;
  }): Promise<SdkExecResult>;
  start_command(id: string, cmd: string | readonly string[], options?: {
    cwd?: string; env?: Record<string, string>;
  }): Promise<SdkCommand>;
  get_command(id: string, execId: string): Promise<SdkCommand>;
  get_command_output(id: string, execId: string, query?: { seq?: number }): Promise<SdkCommandOutput>;
  kill_command(id: string, execId: string, signal?: string): Promise<SdkCommand>;
  stream_command(id: string, cmd: readonly string[], options: {
    stdin: boolean; resumable: boolean; encoding: "base64"; cwd?: string;
    env?: Record<string, string>; timeout_s: number; hangup_s: number;
  }, handlers: { onStdout(text: string): void; onStderr(text: string): void }): SdkCommandStream;
  read_file(id: string, path: string): Promise<Uint8Array>;
  write_file(id: string, path: string, content: string | Uint8Array): Promise<unknown>;
  keep_snapshot(request: { sandbox_id: string; label?: string }): Promise<SdkSnapshot>;
  delete_snapshot(id: string): Promise<unknown>;
}

interface GroundboxModule {
  Groundbox: new (options: { apiKey: string; baseUrl?: string; userAgent?: string }) => GroundboxClient;
}

/** What `@groundbox/sdk` throws: the API's code, the HTTP status and details. */
interface GroundboxApiError {
  code: string;
  status: number;
  message: string;
  details?: Record<string, unknown>;
}

export function apiError(error: unknown): GroundboxApiError | undefined {
  if (!(error instanceof Error)) return undefined;
  const candidate = error as Partial<GroundboxApiError>;
  return typeof candidate.code === "string" && typeof candidate.status === "number"
    ? candidate as GroundboxApiError
    : undefined;
}

// Computed at runtime so bundlers (esbuild for the Vercel Function) cannot
// resolve it and pull the optional SDK (and its transitive deps) into output.
const GROUNDBOX_SDK_PACKAGE = ["@groundbox", "sdk"].join("/");
const importSdk = () => import(/* @vite-ignore */ GROUNDBOX_SDK_PACKAGE) as Promise<GroundboxModule>;
let sdkLoader: () => Promise<GroundboxModule> = importSdk;

/** Test seam: replace how the SDK module is loaded. */
export function setGroundboxSdkLoaderForTesting(loader: (() => Promise<GroundboxModule>) | undefined): void {
  sdkLoader = loader ?? importSdk;
}

async function loadSdk(): Promise<GroundboxModule> {
  return sdkLoader().catch(() => {
    throw new Error("Groundbox provider requires '@groundbox/sdk'; install it in the selected deployment");
  });
}

// ── Options ────────────────────────────────────────────────────────────────

export interface GroundboxSandboxOptions {
  apiKey: string;
  /** API base ending in /v1; the SDK defaults to https://api.groundbox.dev/v1. */
  apiUrl?: string;
  /** A Groundbox template (name or id). Unset: the account's default template. */
  template?: string;
  /** A Docker image to start from instead of a template. */
  image?: string;
  cpus?: number;
  memoryGb?: number;
  /** Minutes until Groundbox pauses an idle-forgotten sandbox. The host renews it while a turn runs. */
  timeoutMinutes: number;
  /** How long a sandbox from a new image may take to become ready. */
  readyTimeoutSeconds: number;
  /** Default per-command timeout in ms. */
  defaultTimeoutMs: number;
}

function positive(value: string | undefined, fallback: number | undefined, name: string): number | undefined {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
  return parsed;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function optionsFromEnvironment(env: SandboxFactoryEnv, ctx?: Pick<SandboxFactoryContext, "image">): GroundboxSandboxOptions {
  const apiKey = nonEmpty(env.GROUNDBOX_API_KEY);
  if (!apiKey) {
    throw new Error("SANDBOX_PROVIDER=groundbox requires GROUNDBOX_API_KEY (run pnpm setup:groundbox to sign in, or create one at https://app.groundbox.dev/keys)");
  }
  const template = nonEmpty(env.GROUNDBOX_TEMPLATE);
  // An Environment-selected catalog image wins; then an explicit Groundbox
  // template; then the process-wide SANDBOX_IMAGE; else Groundbox's default.
  const image = ctx?.image?.reference ?? (template === undefined ? nonEmpty(env.SANDBOX_IMAGE) : undefined);
  return {
    apiKey,
    apiUrl: nonEmpty(env.GROUNDBOX_API_URL),
    template: ctx?.image === undefined ? template : undefined,
    image,
    cpus: positive(env.GROUNDBOX_CPUS, undefined, "GROUNDBOX_CPUS"),
    memoryGb: positive(env.GROUNDBOX_MEMORY_GB, undefined, "GROUNDBOX_MEMORY_GB"),
    timeoutMinutes: Math.ceil(positive(env.GROUNDBOX_TIMEOUT_MINUTES, 30, "GROUNDBOX_TIMEOUT_MINUTES")!),
    readyTimeoutSeconds: positive(env.GROUNDBOX_READY_TIMEOUT_SECONDS, 600, "GROUNDBOX_READY_TIMEOUT_SECONDS")!,
    defaultTimeoutMs: 120_000,
  };
}

export async function clientFor(options: GroundboxSandboxOptions): Promise<GroundboxClient> {
  const sdk = await loadSdk();
  return new sdk.Groundbox({
    apiKey: options.apiKey,
    ...(options.apiUrl ? { baseUrl: options.apiUrl } : {}),
    userAgent: "open-managed-agents",
  });
}

// ── Errors and retries ─────────────────────────────────────────────────────

const PAUSE_POLL_MS = 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long to wait before retrying, for a refusal that asks to be retried. */
export function retryAfterMs(error: unknown): number | undefined {
  const api = apiError(error);
  if (!api || (api.code !== "rate_limited" && api.status !== 429 && api.status !== 503)) return undefined;
  const seconds = Number(api.details?.retry_after_s);
  return Math.min(MAX_RETRY_WAIT_MS, (Number.isFinite(seconds) && seconds >= 0 ? seconds : 1) * 1_000);
}

/** Retry rate limits and brief unavailability, honouring the API's Retry-After. */
export async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const wait = retryAfterMs(error);
      if (wait === undefined || attempt >= RETRY_ATTEMPTS) throw error;
      await sleep(wait);
    }
  }
}

export function trialMinutes(api: GroundboxApiError): number | undefined {
  const minutes = Number(api.details?.max_sandbox_minutes);
  return Number.isSafeInteger(minutes) && minutes > 0 ? minutes : undefined;
}

/**
 * What an operator can do about a refusal. Groundbox's own message is not
 * passed on: SDK errors can carry request details, and these errors reach
 * Session events.
 */
export function groundboxError(operation: string, error: unknown): Error {
  const api = apiError(error);
  if (!api) return new Error(`Groundbox ${operation} failed`);
  if (api.code === "trial_credit_exhausted") {
    return new Error("Groundbox: the account's free credit is used up. Add a card at https://app.groundbox.dev to keep running sandboxes");
  }
  if (api.code === "trial_limit") {
    const limit = typeof api.details?.limit === "string" ? api.details.limit : "unknown";
    if (limit === "sandbox_size") {
      return new Error("Groundbox: free-trial sandboxes cannot be this size; lower GROUNDBOX_CPUS / GROUNDBOX_MEMORY_GB or add a card at https://app.groundbox.dev");
    }
    if (limit === "sandbox_lifetime") {
      const minutes = trialMinutes(api);
      return new Error(`Groundbox: free-trial sandboxes live at most ${minutes ?? "a limited number of"} minutes; add a card at https://app.groundbox.dev to keep them longer`);
    }
    return new Error(`Groundbox: free-trial limit reached (${limit}); add a card at https://app.groundbox.dev`);
  }
  if (api.status === 401 || api.status === 403) {
    return new Error(`Groundbox rejected GROUNDBOX_API_KEY (HTTP ${api.status}); run pnpm setup:groundbox or create a new key at https://app.groundbox.dev/keys`);
  }
  return new Error(`Groundbox ${operation} failed (HTTP ${api.status} ${api.code})`);
}

/** A 404 about a path inside the sandbox, not about the sandbox itself. */
function missingFile(error: unknown): boolean {
  const api = apiError(error);
  return api?.status === 404 && /^No such file/i.test(api.message);
}

// ── Sandbox ────────────────────────────────────────────────────────────────

function runtimeStatus(status: SandboxStatus): SandboxRuntimeStatus {
  switch (status) {
    case "queued": case "starting": case "running": case "resuming":
      return "running";
    case "pausing": case "paused":
      return "suspended";
    // shut_down keeps the disk but not memory or processes: the Session's
    // sandbox as it was is gone, and `resume` boots it again from its disk.
    case "shutting_down": case "shut_down": case "stopping": case "stopped": case "failed":
      return "stopped";
  }
}

function combineOutput(stdout: string, stderr: string, exitCode: number): string {
  const separator = stdout.length > 0 && !stdout.endsWith("\n") ? "\n" : "";
  return (stdout + (stderr ? `${separator}${stderr}` : "")).replace(/\s+$/, "")
    + (exitCode !== 0 ? `\n[exit ${exitCode}]` : "");
}

const SESSION_OUTPUTS_DIR = "/mnt/session/outputs";

export class GroundboxSandbox
  implements FullHarnessSandboxPort, SandboxSessionOutputMountPort
{
  private env: Record<string, string> = {};
  private secrets: Array<{ prefix: string; values: Record<string, string> }> = [];
  private destroyed = false;

  constructor(
    private readonly client: GroundboxClient,
    readonly id: string,
    private readonly options: GroundboxSandboxOptions,
    /** The image's working directory, probed when the sandbox was allocated (ADR 0016). */
    readonly workspaceRoot: string,
  ) {}

  /** One API call about this sandbox: retried on rate limits, a 404 means it is gone. */
  private async call<T>(operation: string, run: () => Promise<T>): Promise<T> {
    if (this.destroyed) throw new Error("Groundbox sandbox has been destroyed");
    try {
      return await withRetry(run);
    } catch (error) {
      if (error instanceof SandboxGoneError) throw error;
      if (missingFile(error)) throw new Error(`No such file in the Groundbox sandbox (${operation})`);
      if (apiError(error)?.status === 404) throw new SandboxGoneError(`Groundbox sandbox ${this.id} no longer exists`);
      throw groundboxError(operation, error);
    }
  }

  // Runtime Port ------------------------------------------------------------

  runtimeHandle(): SandboxRuntimeHandle {
    return { provider: PROVIDER, runtimeId: this.id };
  }

  runtimeCapabilities(): SandboxRuntimeCapabilities {
    // Pausing keeps memory and running processes; a snapshot holds memory and
    // disk and starts a new sandbox exactly where this one was.
    return { lease: true, suspend: ["filesystem", "memory"], checkpoint: ["filesystem", "memory"] };
  }

  async status(): Promise<SandboxRuntimeStatus> {
    if (this.destroyed) return "stopped";
    try {
      return runtimeStatus((await withRetry(() => this.client.get_sandbox(this.id))).status);
    } catch (error) {
      if (apiError(error)?.status === 404) return "stopped";
      throw groundboxError("status", error);
    }
  }

  async renewLease({ ttlMs }: { ttlMs: number }): Promise<void> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("Groundbox lease ttlMs must be a positive integer");
    // timeout_minutes counts from now; on expiry the sandbox pauses (memory kept).
    const minutes = Math.max(1, Math.ceil(ttlMs / 60_000));
    await this.call("renew", () => this.client.update_sandbox(this.id, { timeout_minutes: minutes }));
  }

  async suspend({ kind }: { kind: SandboxCheckpointKind }): Promise<SandboxCheckpointHandle> {
    if (kind !== "filesystem" && kind !== "memory") throw new Error("Unsupported Groundbox suspend kind");
    // A pause always keeps memory, which also satisfies a filesystem suspend.
    // wake_on_request: the next command or file call resumes it.
    await this.call("pause", () => this.client.pause_sandbox(this.id, { wake_on_request: true }));
    return { provider: PROVIDER, checkpointId: this.id, sourceRuntimeId: this.id, kind, scope: "runtime" };
  }

  async resume(checkpoint: SandboxCheckpointHandle): Promise<void> {
    if (checkpoint.provider !== PROVIDER || checkpoint.scope !== "runtime"
      || checkpoint.checkpointId !== this.id || checkpoint.sourceRuntimeId !== this.id) {
      throw new Error("Groundbox runtime can only resume its own runtime-scoped checkpoint");
    }
    const sandbox = await this.call("resume", () => this.client.get_sandbox(this.id));
    await this.call("resume", () => wake(this.client, sandbox, this.options));
  }

  async checkpoint({ kind, name }: { kind: SandboxCheckpointKind; name?: string }): Promise<SandboxCheckpointHandle> {
    if (kind !== "filesystem" && kind !== "memory") throw new Error("Unsupported Groundbox checkpoint kind");
    // keep_snapshot waits until the snapshot is ready; the sandbox runs on.
    const snapshot = await this.call("snapshot", () => this.client.keep_snapshot({
      sandbox_id: this.id, ...(name ? { label: name.slice(0, 200) } : {}),
    }));
    return { provider: PROVIDER, checkpointId: snapshot.id, sourceRuntimeId: this.id, kind, scope: "portable" };
  }

  // Sandbox Port ------------------------------------------------------------

  async resolveWorkspaceRoot(): Promise<string> {
    return this.workspaceRoot;
  }

  /** Relative paths resolve against the workspace root, like `exec`. */
  resolvePath(path: string): string {
    return path.startsWith("/") ? path : `${this.workspaceRoot}/${path}`;
  }

  async setEnvVars(env: Record<string, string>): Promise<void> {
    Object.assign(this.env, env);
  }

  registerCommandSecrets(prefix: string, values: Record<string, string>): void {
    this.secrets.push({ prefix, values });
  }

  private commandEnv(command: string, extra?: Record<string, string | undefined>): Record<string, string> {
    const result = { ...this.env };
    for (const item of this.secrets) if (command.startsWith(item.prefix)) Object.assign(result, item.values);
    for (const [key, value] of Object.entries(extra ?? {})) if (value !== undefined) result[key] = value;
    return result;
  }

  async execRaw(
    command: string,
    options: { stdin?: string; timeoutMs?: number } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const timeoutMs = options.timeoutMs ?? this.options.defaultTimeoutMs;
    const seconds = Math.min(MAX_EXEC_SECONDS, Math.max(1, Math.ceil(timeoutMs / 1_000)));
    const wireCommand = options.stdin === undefined
      ? command
      : `printf '%s' '${Buffer.from(options.stdin, "utf8").toString("base64")}' | base64 -d | /bin/sh -c '${command.replaceAll("'", "'\\''")}'`;
    const result = await this.call("exec", () => this.client.run_command(this.id, wireCommand, {
      cwd: this.workspaceRoot,
      env: this.commandEnv(command),
      timeout_s: seconds,
      signal: AbortSignal.timeout(seconds * 1_000 + 30_000),
    }));
    return { exitCode: result.exit_code, stdout: result.stdout, stderr: result.stderr };
  }

  async exec(command: string, timeout?: number): Promise<string> {
    const timeoutMs = timeout ?? this.options.defaultTimeoutMs;
    const seconds = Math.min(MAX_EXEC_SECONDS, Math.max(1, Math.ceil(timeoutMs / 1_000)));
    const result = await this.call("exec", () => this.client.run_command(this.id, command, {
      cwd: this.workspaceRoot,
      env: this.commandEnv(command),
      timeout_s: seconds,
      // The server ends the command when the request is dropped.
      signal: AbortSignal.timeout(seconds * 1_000 + 30_000),
    }));
    const output = combineOutput(result.stdout, result.stderr, result.exit_code);
    return result.timed_out ? `${output}\n[timed out after ${seconds}s]` : output;
  }

  async startProcess(command: string): Promise<ProcessHandle> {
    const started = await this.call("start", () => this.client.start_command(this.id, command, {
      cwd: this.workspaceRoot, env: this.commandEnv(command),
    }));
    const call = <T>(operation: string, run: () => Promise<T>) => this.call(operation, run);
    const { client, id } = this;
    return {
      id: started.id,
      pid: started.pid ?? 0,
      async kill(signal: string) {
        await call("kill", () => client.kill_command(id, started.id, signal || "SIGTERM"));
      },
      async getLogs() {
        let stdout = "";
        let stderr = "";
        let seq = 0;
        for (;;) {
          const page = await call("logs", () => client.get_command_output(id, started.id, { seq }));
          stdout += page.stdout;
          stderr += page.stderr;
          if (!page.more || page.seq === seq) return { stdout, stderr };
          seq = page.seq;
        }
      },
      async getStatus() {
        const command = await call("status", () => client.get_command(id, started.id));
        // The vocabulary the harness's process polling expects.
        if (command.state === "running") return "running";
        if (command.state === "lost") return "killed";
        return command.exit_code === 0 ? "completed" : "error";
      },
    };
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    return this.call("read", () => this.client.read_file(this.id, this.resolvePath(path)));
  }

  async readFile(path: string): Promise<string> {
    return Buffer.from(await this.readFileBytes(path)).toString("utf8");
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    const target = this.resolvePath(path);
    // Parent folders are made; files over 16 MiB go up in parts.
    await this.call("write", () => this.client.write_file(this.id, target, bytes));
    return target;
  }

  async writeFile(path: string, content: string): Promise<string> {
    return this.writeFileBytes(path, Buffer.from(content, "utf8"));
  }

  async spawnDuplexProcess(spec: SandboxDuplexProcessSpec): Promise<SandboxDuplexProcess> {
    if (this.destroyed) throw new Error("Groundbox sandbox has been destroyed");
    let stdoutSink!: ReadableStreamDefaultController<Uint8Array>;
    let stderrSink!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start: (controller) => { stdoutSink = controller; } });
    const stderr = new ReadableStream<Uint8Array>({ start: (controller) => { stderrSink = controller; } });
    let stream: SdkCommandStream;
    try {
      stream = this.client.stream_command(this.id, [spec.command, ...(spec.args ?? [])], {
        stdin: true,
        // Resumable: a dropped connection does not end the harness process.
        resumable: true,
        encoding: "base64",
        cwd: spec.cwd ?? this.workspaceRoot,
        env: this.commandEnv(spec.command, spec.env),
        timeout_s: DUPLEX_SECONDS,
        // Ends the process when nothing has followed it for 5 minutes.
        hangup_s: 300,
      }, {
        onStdout: (text) => stdoutSink.enqueue(Buffer.from(text, "base64")),
        onStderr: (text) => stderrSink.enqueue(Buffer.from(text, "base64")),
      });
    } catch (error) {
      throw groundboxError("spawn", error);
    }
    const exited = stream.done.then(
      (result) => {
        stdoutSink.close();
        stderrSink.close();
        return { code: result.exit_code, signal: null };
      },
      (error: unknown) => {
        const failure = groundboxError("stream", error);
        stdoutSink.error(failure);
        stderrSink.error(failure);
        return { code: null, signal: "SIGKILL" };
      },
    );
    const { client, id } = this;
    return {
      stdin: new WritableStream<Uint8Array>({
        write: (chunk) => stream.write(chunk),
        close: () => stream.end(),
      }),
      stdout,
      stderr,
      exited,
      async kill() {
        stream.kill();
      },
      async confirmSandboxGone() {
        try {
          return runtimeStatus((await client.get_sandbox(id)).status) === "stopped";
        } catch (error) {
          if (apiError(error)?.status === 404) return true;
          throw groundboxError("status", error);
        }
      },
    };
  }

  async startManagedProcess(spec: SandboxManagedProcessSpec): Promise<SandboxManagedProcessHandle> {
    if (this.destroyed) throw new Error("Groundbox sandbox has been destroyed");
    return startManagedProcessViaDuplex(this, spec, { idPrefix: PROVIDER, defaultCwd: this.workspaceRoot });
  }

  // Session outputs ----------------------------------------------------------

  sessionOutputMountCapabilities(): { durability: "best_effort" } {
    // Outputs stay on the sandbox's disk (kept across pause) until the host
    // collects them with exec + readFileBytes; there is no native bucket mount.
    return { durability: "best_effort" };
  }

  async mountSessionOutputs(_opts: { tenantId: string; sessionId: string }): Promise<void> {
    const made = await this.call("prepare outputs", () =>
      this.client.run_command(this.id, ["mkdir", "-p", SESSION_OUTPUTS_DIR], { timeout_s: 30 }),
    );
    if (made.exit_code !== 0) throw new Error("Groundbox could not prepare the Session output directory");
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    try {
      await withRetry(() => this.client.delete_sandbox(this.id));
    } catch (error) {
      if (apiError(error)?.status !== 404) throw groundboxError("delete", error);
    }
    this.destroyed = true;
  }
}

// ── Allocation ─────────────────────────────────────────────────────────────

/** Bring a paused, pausing or shut-down sandbox back to running. */
export async function wake(client: GroundboxClient, sandbox: SdkSandbox, options: GroundboxSandboxOptions): Promise<void> {
  let current = sandbox;
  if (current.status === "stopped" || current.status === "failed" || current.status === "stopping") {
    throw new SandboxGoneError(`Groundbox sandbox ${sandbox.id} is ${current.status}; cannot attach`);
  }
  // A pause in flight must land before it can be resumed. The SDK's
  // wait_for_sandbox only waits through queued/starting/resuming, so poll here.
  const deadline = Date.now() + options.readyTimeoutSeconds * 1000;
  while ((current.status === "pausing" || current.status === "shutting_down") && Date.now() < deadline) {
    await sleep(PAUSE_POLL_MS);
    current = await withRetry(() => client.get_sandbox(sandbox.id));
  }
  if (current.status === "paused") current = await withRetry(() => client.resume_sandbox(sandbox.id));
  else if (current.status === "shut_down") current = await withRetry(() => client.start_sandbox(sandbox.id));
  if (current.status !== "running") {
    current = await withRetry(() => client.wait_for_sandbox(sandbox.id, { timeout_s: options.readyTimeoutSeconds }));
  }
  if (current.status !== "running") throw new Error(`Groundbox sandbox ${sandbox.id} did not start (${current.status})`);
  await withRetry(() => client.update_sandbox(sandbox.id, { timeout_minutes: options.timeoutMinutes }));
}

/** The working directory of a command run without one: the image's WORKDIR (ADR 0016). */
export async function prepareWorkspace(client: GroundboxClient, id: string): Promise<string> {
  const probe = await withRetry(() => client.run_command(id, "pwd", { timeout_s: 30 }));
  if (probe.exit_code !== 0) throw new Error("Groundbox could not resolve the sandbox working directory");
  const workspaceRoot = workspaceRootFromProbe(probe.stdout);
  const made = await withRetry(() => client.run_command(id, ["mkdir", "-p", workspaceRoot, PLATFORM_ROOT], { timeout_s: 30 }));
  if (made.exit_code !== 0) throw new Error("Groundbox could not prepare the sandbox workspace");
  return workspaceRoot;
}

export async function createSandbox(client: GroundboxClient, spec: Record<string, unknown>): Promise<SdkSandbox> {
  // One idempotency key per spec: a retried create never starts a second sandbox.
  const idempotencyKey = randomUUID();
  return withRetry(() => client.create_sandbox(spec, { idempotencyKey }));
}

async function allocate(ctx: SandboxFactoryContext, env: SandboxFactoryEnv, snapshotId?: string): Promise<GroundboxSandbox> {
  const options = optionsFromEnvironment(env, ctx);
  const client = await clientFor(options);
  const spec: Record<string, unknown> = {
    metadata: {
      "oma-session-id": ctx.sessionId,
      ...(ctx.allocationId ? { "oma-allocation-id": ctx.allocationId } : {}),
    },
    timeout_minutes: options.timeoutMinutes,
    // On timeout it pauses with memory kept, and the next call wakes it.
    on_timeout: "pause",
    wake_on_request: true,
    ...(options.cpus === undefined ? {} : { cpus: options.cpus }),
    ...(options.memoryGb === undefined ? {} : { memory_gb: options.memoryGb }),
  };
  // A snapshot keeps its source's user and an image always runs as root;
  // a template sandbox runs every command as root like the other providers.
  if (snapshotId !== undefined) spec.snapshot_id = snapshotId;
  else if (options.image !== undefined) spec.image = options.image;
  else spec.user = "root";
  if (snapshotId === undefined && options.template !== undefined) spec.template = options.template;

  let sandbox: SdkSandbox;
  try {
    sandbox = await createSandbox(client, spec).catch(async (error: unknown) => {
      // Free-trial sandboxes live a limited time: start one for as long as allowed.
      const api = apiError(error);
      const minutes = api?.code === "trial_limit" && api.details?.limit === "sandbox_lifetime" ? trialMinutes(api) : undefined;
      if (minutes === undefined) throw error;
      return createSandbox(client, { ...spec, timeout_minutes: Math.min(minutes, options.timeoutMinutes) });
    });
  } catch (error) {
    throw groundboxError(snapshotId === undefined ? "create" : "restore", error);
  }
  try {
    // The first sandbox from a new image is queued while the image becomes a disk.
    if (sandbox.status !== "running") {
      sandbox = await withRetry(() => client.wait_for_sandbox(sandbox.id, { timeout_s: options.readyTimeoutSeconds }));
    }
    if (sandbox.status !== "running") {
      throw new Error(`Groundbox sandbox did not start (${sandbox.status}${sandbox.error ? `: ${sandbox.error.slice(0, 200)}` : ""})`);
    }
    return new GroundboxSandbox(client, sandbox.id, options, await prepareWorkspace(client, sandbox.id));
  } catch (error) {
    // Nothing references the new sandbox yet, so nothing else would delete it.
    await client.delete_sandbox(sandbox.id).catch(() => undefined);
    throw error instanceof Error && /^(Groundbox|Sandbox reported)/.test(error.message) ? error : groundboxError("create", error);
  }
}

async function attach(handle: SandboxRuntimeHandle, ctx: SandboxFactoryContext, env: SandboxFactoryEnv): Promise<GroundboxSandbox> {
  if (handle.provider !== PROVIDER || !handle.runtimeId) throw new Error("Incompatible Groundbox runtime handle");
  const options = optionsFromEnvironment(env, ctx);
  const client = await clientFor(options);
  try {
    const sandbox = await withRetry(() => client.get_sandbox(handle.runtimeId));
    await wake(client, sandbox, options);
    return new GroundboxSandbox(client, handle.runtimeId, options, await prepareWorkspace(client, handle.runtimeId));
  } catch (error) {
    if (error instanceof SandboxGoneError) throw error;
    if (apiError(error)?.status === 404) throw new SandboxGoneError(`Groundbox sandbox ${handle.runtimeId} no longer exists`);
    throw error instanceof Error && /^(Groundbox|Sandbox reported)/.test(error.message) ? error : groundboxError("resume", error);
  }
}

export const sandboxProvider: SandboxProviderPort<GroundboxSandbox> = {
  create: (ctx, env) => allocate(ctx, env),
  resume: (handle, ctx, env) => attach(handle, ctx, env),
  async restore(checkpoint, ctx, env) {
    if (checkpoint.provider !== PROVIDER || checkpoint.scope !== "portable" || !checkpoint.checkpointId) {
      throw new Error("Groundbox provider received an incompatible portable checkpoint");
    }
    return allocate(ctx, env, checkpoint.checkpointId);
  },
  async discard(checkpoint, env) {
    if (checkpoint.provider !== PROVIDER || checkpoint.scope !== "portable") return;
    const client = await clientFor(optionsFromEnvironment(env));
    try {
      await withRetry(() => client.delete_snapshot(checkpoint.checkpointId));
    } catch (error) {
      if (apiError(error)?.status !== 404) throw groundboxError("discard", error);
    }
  },
};

// Every create owns a fresh Groundbox sandbox; resume and destroy use its id.
export const sandboxFactory: SandboxFactory = Object.assign(
  (ctx: SandboxFactoryContext, env: SandboxFactoryEnv) => sandboxProvider.create(ctx, env),
  { capabilities: { allocationIsolation: true } },
);
