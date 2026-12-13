// boxd adapter: one boxd machine (a full Ubuntu VM) per Session sandbox,
// driven through the official `@boxd-sh/sdk`.
//
// The SDK is an optional peer dependency and is imported lazily, so this
// package compiles and loads without it. A deployment that selects
// SANDBOX_PROVIDER=boxd installs it: `pnpm add -w @boxd-sh/sdk`.
//
// The factory creates the machine, waits until an exec round trip works,
// and prepares /workspace before it returns. Every machine is created with
// `isolated: true`: it never joins the account's private network, has no
// metadata endpoint and holds no boxd credential. The API key stays in this
// process and is never passed into the machine.
//
// SDK mapping:
//   exec              → machines.exec (cwd /workspace, env per call, timeout)
//   spawnDuplexProcess → machines.streamExec (live stdin, stdout, stderr)
//   startManagedProcess → spawnDuplexProcess under `/usr/bin/env -i`
//                       (startManagedProcessViaDuplex from sandbox-port-kit)
//   read/writeFile*   → machines.files.download / upload
//   suspend / resume  → machines.hibernate / wake (disk and memory kept)
//   destroy           → machines.delete (by the id create returned)
//
// The Sandbox SDK v2 adapter over this runtime is in ./v2.

import { randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import type {
  FullHarnessSandboxPort,
  SandboxCheckpointHandle,
  SandboxCheckpointKind,
  SandboxDuplexProcess,
  SandboxDuplexProcessSpec,
  SandboxFactory,
  SandboxFactoryContext,
  SandboxFactoryEnv,
  SandboxManagedProcessHandle,
  SandboxManagedProcessSpec,
  SandboxRuntimeCapabilities,
  SandboxRuntimeHandle,
  SandboxRuntimeStatus,
} from "@open-managed-agents/sandbox";
import { DEFAULT_WORKSPACE_ROOT, PLATFORM_ROOT, SandboxGoneError } from "@open-managed-agents/sandbox";
import { SESSION_OUTPUTS_PATH } from "@open-managed-agents/runtime-resource-contract";
import { startManagedProcessViaDuplex } from "@open-managed-agents/sandbox-port-kit";

export const BOXD_PROVIDER = "boxd";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const MACHINE_SIZES = new Set([1, 2, 4, 8]);

// ── The SDK surface this adapter uses ─────────────────────────────────
// Structural types, so tests can pass a fake built from the same shapes.

export interface BoxdExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface BoxdExecStream {
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly stderr: AsyncIterable<Uint8Array>;
  write(data: Uint8Array | string): void;
  end(): void;
  wait(): Promise<number>;
  close(): void;
}

/** The machine fields the adapter reads. */
export interface BoxdMachineInfo {
  id: string;
  name: string;
  /** pending, starting, running, suspended, hibernated, stopped, failed, destroyed, migrating */
  status: string;
  labels: Record<string, string>;
  createdAt: Date | null;
}

export interface BoxdMachinesClient {
  create(params: Record<string, unknown>): Promise<{ id: string; name: string }>;
  get(id: string): Promise<BoxdMachineInfo>;
  list(params: { org?: string; labels?: Record<string, string> }): Promise<BoxdMachineInfo[]>;
  hibernate(id: string): Promise<void>;
  /** Brings a machine in standby or hibernated back to running. */
  wake(id: string): Promise<void>;
  start(id: string): Promise<void>;
  waitUntilReady(id: string, params?: { timeout?: number }): Promise<unknown>;
  exec(id: string, params: {
    command: string | string[];
    cwd?: string;
    env?: Record<string, string>;
    timeout?: number;
  }): Promise<BoxdExecResult>;
  streamExec(id: string, params: {
    command: string | string[];
    cwd?: string;
    env?: Record<string, string>;
  }): BoxdExecStream;
  delete(id: string): Promise<void>;
  files: {
    upload(id: string, path: string, source: Uint8Array): Promise<number>;
    download(id: string, path: string): Promise<Uint8Array>;
  };
}

export interface BoxdClient {
  machines: BoxdMachinesClient;
  /** Closes the client's connection. */
  close(): Promise<void>;
}

/** What the adapter needs from the `@boxd-sh/sdk` module. */
export interface BoxdSdkModule {
  Boxd: new (options: { apiKey: string; region?: string }) => BoxdClient;
  /** A missing machine, or a missing file on files.download. */
  NotFoundError: abstract new (...args: never[]) => Error;
  /** Too many requests: retry after a pause. */
  RateLimitError?: abstract new (...args: never[]) => Error;
  /** The machine is in a state that refuses the call right now. */
  ConflictError?: abstract new (...args: never[]) => Error;
}

// ── Configuration ──────────────────────────────────────────────────────

export interface BoxdSandboxOptions {
  apiKey: string;
  /** Organization (name or id) the machines are created in. */
  org?: string;
  /** Region (`fra`, `nyc`, ...). Unset = the key's default region. */
  region?: string;
  /** Snapshot to boot new machines from. Unset = boxd's default Ubuntu image. */
  snapshot?: string;
  /** vCPU count: 1, 2, 4 or 8 (4, 8, 16 or 32 GiB RAM). Unset = the org default. */
  vcpu?: number;
  /** Machine name prefix; a random suffix makes every name unique. */
  namePrefix: string;
  /** Extra machine labels. */
  labels: Record<string, string>;
  /** How long create may take until the first exec round trip works. */
  readyTimeoutMs: number;
  /** exec timeout when the caller passes none. */
  defaultTimeoutMs: number;
}

/** Label naming the machine it was created on. A fork or a restore copies
 * the labels but gets a new name, so the copy never passes for the sandbox. */
export const BOXD_MACHINE_LABEL = "oma-machine";

/** Machine states that will not run again: the sandbox is gone. */
export const GONE_STATUSES: ReadonlySet<string> = new Set(["failed", "destroyed"]);

/** SandboxRuntimePort status of a machine status. */
export function runtimeStatusOf(status: string): SandboxRuntimeStatus {
  if (status === "running") return "running";
  if (status === "suspended" || status === "hibernated") return "suspended";
  if (status === "stopped" || GONE_STATUSES.has(status)) return "stopped";
  return "unknown";
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

/** BOXD_LABELS: comma-separated `key=value` pairs. */
export function labelsFromEnvironment(raw: string | undefined): Record<string, string> {
  const labels: Record<string, string> = {};
  if (raw === undefined || raw.trim() === "") return labels;
  for (const pair of raw.split(",")) {
    const index = pair.indexOf("=");
    const key = (index < 0 ? pair : pair.slice(0, index)).trim();
    if (key === "") throw new Error("BOXD_LABELS must be comma-separated key=value pairs");
    labels[key] = index < 0 ? "" : pair.slice(index + 1).trim();
  }
  return labels;
}

export function optionsFromEnvironment(env: SandboxFactoryEnv): BoxdSandboxOptions {
  const apiKey = env.BOXD_API_KEY?.trim();
  if (!apiKey) throw new Error("SANDBOX_PROVIDER=boxd requires BOXD_API_KEY");
  const vcpu = env.BOXD_VCPU === undefined || env.BOXD_VCPU.trim() === ""
    ? undefined
    : Number(env.BOXD_VCPU);
  if (vcpu !== undefined && !MACHINE_SIZES.has(vcpu)) throw new Error("BOXD_VCPU must be 1, 2, 4 or 8");
  const snapshot = env.BOXD_SNAPSHOT?.trim() || undefined;
  const namePrefix = env.BOXD_NAME_PREFIX?.trim() || "oma-";
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/u.test(namePrefix)) {
    throw new Error("BOXD_NAME_PREFIX must be lowercase letters, digits and hyphens, at most 40 characters");
  }
  return {
    apiKey,
    org: env.BOXD_ORG?.trim() || undefined,
    region: env.BOXD_REGION?.trim() || undefined,
    snapshot,
    vcpu,
    namePrefix,
    labels: labelsFromEnvironment(env.BOXD_LABELS),
    readyTimeoutMs: positiveInteger(env.BOXD_READY_TIMEOUT_MS, 120_000, "BOXD_READY_TIMEOUT_MS"),
    defaultTimeoutMs: positiveInteger(env.BOXD_EXEC_TIMEOUT_MS, 120_000, "BOXD_EXEC_TIMEOUT_MS"),
  };
}

/** Label values follow the usual 63-character rule; ids that do not fit are trimmed. */
export function labelValue(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/gu, "-").slice(0, 63).replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/gu, "");
}

function sessionLabels(ctx: SandboxFactoryContext): Record<string, string> {
  const labels: Record<string, string> = { "oma-managed": "true" };
  const session = labelValue(ctx.sessionId);
  if (session) labels["oma-session-id"] = session;
  if (ctx.allocationId !== undefined) {
    const allocation = labelValue(ctx.allocationId);
    if (allocation) labels["oma-allocation-id"] = allocation;
  }
  return labels;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

// Computed at runtime so bundlers (esbuild for the Vercel Function) cannot
// resolve it and pull the optional SDK into their output.
const SDK_PACKAGE = ["@boxd-sh", "sdk"].join("/");

export async function loadSdk(): Promise<BoxdSdkModule> {
  try {
    return await import(/* @vite-ignore */ SDK_PACKAGE) as BoxdSdkModule;
  } catch {
    throw new Error("boxd provider requires '@boxd-sh/sdk'; install it in the selected deployment");
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ── Sandbox ────────────────────────────────────────────────────────────

/** Whether `command` runs the program `prefix` names. A prefix that ends in
 * whitespace matches as given; otherwise the next character must end the
 * word, so `gh` matches `gh pr list` but not `gh-other`. */
export function commandMatchesPrefix(command: string, prefix: string): boolean {
  if (!command.startsWith(prefix)) return false;
  if (prefix === "" || /\s$/u.test(prefix)) return true;
  const next = command.charAt(prefix.length);
  return next === "" || /\s/u.test(next);
}

export class BoxdSandbox implements FullHarnessSandboxPort {
  private env: Record<string, string> = {};
  private secrets: Array<{ prefix: string; values: Record<string, string> }> = [];
  private destroyed = false;
  private readonly openProcesses = new Set<SandboxDuplexProcess>();

  constructor(
    private readonly client: BoxdClient,
    /** The machine id create returned. Every call addresses it by id. */
    readonly id: string,
    readonly name: string,
    private readonly options: Pick<BoxdSandboxOptions, "defaultTimeoutMs" | "readyTimeoutMs">,
    private readonly isNotFound: (error: unknown) => boolean,
    readonly workspaceRoot: string = DEFAULT_WORKSPACE_ROOT,
    /** Whether destroy closes the client. The v2 adapter shares one client
     * across its sandboxes and keeps it open. */
    private readonly ownsClient = true,
  ) {}

  private live(): void {
    if (this.destroyed) throw new Error("boxd sandbox has been destroyed");
  }

  /** The error for a failed call. Not found means the machine is gone (exec
   * and upload never report a missing path that way), which the core treats
   * as a lost sandbox. */
  private failure(operation: string, error: unknown): Error {
    const message = `boxd ${operation} failed: ${messageOf(error)}`;
    return this.isNotFound(error) ? new SandboxGoneError(message, { cause: error }) : new Error(message, { cause: error });
  }

  async resolveWorkspaceRoot(): Promise<string> { return this.workspaceRoot; }

  /** Relative paths resolve against the workspace root, like `exec`. */
  resolvePath(path: string): string {
    return path.startsWith("/") ? path : `${this.workspaceRoot}/${path}`;
  }

  async setEnvVars(envVars: Record<string, string>): Promise<void> {
    for (const name of Object.keys(envVars)) {
      if (!ENV_NAME.test(name)) throw new TypeError(`Invalid environment variable name: ${JSON.stringify(name)}`);
    }
    this.env = { ...this.env, ...envVars };
  }

  registerCommandSecrets(commandPrefix: string, secrets: Record<string, string>): void {
    for (const name of Object.keys(secrets)) {
      if (!ENV_NAME.test(name)) throw new TypeError(`Invalid environment variable name: ${JSON.stringify(name)}`);
    }
    this.secrets.push({ prefix: commandPrefix, values: secrets });
  }

  /** Session env, then the secrets registered for this command's prefix. */
  commandEnv(command: string): Record<string, string> {
    const result = { ...this.env };
    for (const item of this.secrets) if (commandMatchesPrefix(command, item.prefix)) Object.assign(result, item.values);
    return result;
  }

  async exec(command: string, timeout?: number): Promise<string> {
    this.live();
    const timeoutMs = timeout ?? this.options.defaultTimeoutMs;
    let result: BoxdExecResult;
    try {
      result = await this.client.machines.exec(this.id, {
        command,
        cwd: this.workspaceRoot,
        env: this.commandEnv(command),
        timeout: timeoutMs,
      });
    } catch (error) {
      // The SDK cancels the call at the deadline and the machine kills the
      // command's process group. Report it like any other failed command.
      if (/^exec timed out after /u.test(messageOf(error))) return `[exit timeout after ${timeoutMs}ms]`;
      throw this.failure("exec", error);
    }
    const { stdout, stderr, exitCode } = result;
    // Same shape as the other adapters: combined output, then an exit suffix
    // on a non-zero exit. parseExecResult reads it back.
    const combined = (stdout + (stderr ? `${stdout && !stdout.endsWith("\n") ? "\n" : ""}${stderr}` : "")).trimEnd();
    return combined + (exitCode !== 0 ? `\n[exit ${exitCode}]` : "");
  }

  /** One command with its exit code and separate output, optionally fed
   * `stdin`. Errors other than a non-zero exit throw. */
  async execRaw(command: string, opts: { stdin?: string; timeoutMs?: number } = {}): Promise<BoxdExecResult> {
    this.live();
    const timeoutMs = opts.timeoutMs ?? this.options.defaultTimeoutMs;
    if (opts.stdin === undefined) {
      try {
        const { stdout, stderr, exitCode } = await this.client.machines.exec(this.id, {
          command,
          cwd: this.workspaceRoot,
          env: this.commandEnv(command),
          timeout: timeoutMs,
        });
        // Exactly these three: the SDK's result carries more.
        return { stdout, stderr, exitCode };
      } catch (error) {
        throw this.failure("exec", error);
      }
    }
    // exec takes no stdin: stream it in and collect the output.
    const stream = this.client.machines.streamExec(this.id, {
      command: ["/bin/sh", "-c", command],
      cwd: this.workspaceRoot,
      env: this.commandEnv(command),
    });
    const collect = async (source: AsyncIterable<Uint8Array>) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of source) chunks.push(chunk);
      return Buffer.concat(chunks).toString("utf8");
    };
    try {
      return await withDeadline(timeoutMs, `exec timed out after ${timeoutMs}ms`, async () => {
        stream.write(Buffer.from(opts.stdin!, "utf8"));
        stream.end();
        const [stdout, stderr, exitCode] = await Promise.all([collect(stream.stdout), collect(stream.stderr), stream.wait()]);
        return { stdout, stderr, exitCode };
      });
    } catch (error) {
      // Cancelling the call stops the remote process group.
      stream.close();
      throw this.failure("exec", error);
    }
  }

  async startProcess(): Promise<null> {
    // No log-oriented handle: callers fall back to exec. Live processes use
    // spawnDuplexProcess.
    return null;
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    this.live();
    try {
      return await this.client.machines.files.download(this.id, this.resolvePath(path));
    } catch (error) {
      throw new Error(`boxd readFile ${this.resolvePath(path)} failed: ${messageOf(error)}`, { cause: error });
    }
  }

  async readFile(path: string): Promise<string> {
    return Buffer.from(await this.readFileBytes(path)).toString("utf8");
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    this.live();
    const target = this.resolvePath(path);
    try {
      // Upload creates missing parent directories.
      await this.client.machines.files.upload(this.id, target, bytes);
    } catch (error) {
      throw this.failure(`writeFile ${target}`, error);
    }
    return target;
  }

  async writeFile(path: string, content: string): Promise<string> {
    return this.writeFileBytes(path, Buffer.from(content, "utf8"));
  }

  async spawnDuplexProcess(spec: SandboxDuplexProcessSpec): Promise<SandboxDuplexProcess> {
    this.live();
    const set: Record<string, string> = this.commandEnv(spec.command);
    const unset: string[] = [];
    for (const [name, value] of Object.entries(spec.env ?? {})) {
      if (!ENV_NAME.test(name)) throw new TypeError(`Invalid environment variable name: ${JSON.stringify(name)}`);
      if (value === undefined) {
        unset.push(name);
        delete set[name];
      } else {
        set[name] = value;
      }
    }
    // An explicit undefined removes a variable the machine would otherwise
    // pass down, as the duplex Port requires.
    const argv = [
      ...(unset.length ? ["env", ...unset.flatMap((name) => ["-u", name]), "--"] : []),
      spec.command,
      ...(spec.args ?? []),
    ];
    const stream = this.client.machines.streamExec(this.id, {
      command: argv,
      cwd: spec.cwd ?? this.workspaceRoot,
      env: set,
    });
    const process = duplexProcess(stream);
    this.openProcesses.add(process);
    const forget = () => { this.openProcesses.delete(process); };
    void process.exited.then(forget, forget);
    return process;
  }

  /** A clean-environment launch for Environment Work: `/usr/bin/env -i` over
   * the duplex channel, so no Session or image variable reaches it. */
  async startManagedProcess(spec: SandboxManagedProcessSpec): Promise<SandboxManagedProcessHandle> {
    return startManagedProcessViaDuplex(this, spec, { idPrefix: "boxd" });
  }

  runtimeHandle(): SandboxRuntimeHandle {
    return { provider: BOXD_PROVIDER, runtimeId: this.id };
  }

  /** No provider lease (commands keep the machine awake) and no portable
   * checkpoint (boxd snapshots are not mapped). Suspend hibernates the
   * machine: disk and memory are kept. */
  runtimeCapabilities(): SandboxRuntimeCapabilities {
    return { lease: false, suspend: ["memory"], checkpoint: [] };
  }

  async status(): Promise<SandboxRuntimeStatus> {
    if (this.destroyed) return "stopped";
    try {
      return runtimeStatusOf((await this.client.machines.get(this.id)).status);
    } catch (error) {
      if (this.isNotFound(error)) return "stopped";
      throw new Error(`boxd get failed: ${messageOf(error)}`, { cause: error });
    }
  }

  /** No lease to renew: a machine is never reclaimed while it exists. */
  async renewLease(): Promise<void> {
    this.live();
  }

  async suspend(input: { kind: SandboxCheckpointKind }): Promise<SandboxCheckpointHandle> {
    this.live();
    if (input.kind !== "memory") throw new Error(`boxd sandboxes suspend with memory, not ${input.kind}`);
    try {
      await this.client.machines.hibernate(this.id);
    } catch (error) {
      throw new Error(`boxd hibernate failed: ${messageOf(error)}`, { cause: error });
    }
    return { provider: BOXD_PROVIDER, checkpointId: this.id, sourceRuntimeId: this.id, kind: "memory", scope: "runtime" };
  }

  async resume(checkpoint: SandboxCheckpointHandle): Promise<void> {
    this.live();
    if (checkpoint.provider !== BOXD_PROVIDER || checkpoint.sourceRuntimeId !== this.id) {
      throw new Error("boxd sandbox can only resume its own suspend");
    }
    await wakeMachine(this.client, await this.client.machines.get(this.id), this.options.readyTimeoutMs);
  }

  async checkpoint(): Promise<SandboxCheckpointHandle> {
    throw new Error("the boxd adapter takes no portable checkpoints");
  }

  /** Deletes the machine by id, then closes the client. A failed delete
   * throws and leaves the sandbox open, so the caller can retry. */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    // Live processes end as killed, not as lost streams.
    await Promise.all([...this.openProcesses].map((process) => process.kill("SIGKILL").catch(() => undefined)));
    try {
      await this.client.machines.delete(this.id);
    } catch (error) {
      if (!this.isNotFound(error)) throw new Error(`boxd delete failed: ${messageOf(error)}`, { cause: error });
    }
    this.destroyed = true;
    if (this.ownsClient) await this.client.close().catch(() => undefined);
  }
}

/** Brings a machine back to running: wakes it from standby or hibernation,
 * starts it when stopped, then waits until commands run. */
export async function wakeMachine(client: BoxdClient, machine: BoxdMachineInfo, timeoutMs: number): Promise<void> {
  const { id } = machine;
  try {
    // waitUntilReady alone does not wake a sleeping machine.
    if (machine.status === "hibernated" || machine.status === "suspended") await client.machines.wake(id);
    else if (machine.status === "stopped") await client.machines.start(id);
    if (machine.status !== "running") await client.machines.waitUntilReady(id, { timeout: timeoutMs });
  } catch (error) {
    throw new Error(`boxd machine ${id} did not wake: ${messageOf(error)}`, { cause: error });
  }
}

/** Wraps an SDK exec stream in the duplex Port's web streams. */
export function duplexProcess(stream: BoxdExecStream): SandboxDuplexProcess {
  let requestedSignal: "SIGTERM" | "SIGKILL" | null = null;
  const readable = (source: AsyncIterable<Uint8Array>) => {
    const iterator = source[Symbol.asyncIterator]();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          // A kill cancels the call; that ends the output, it is not an error.
          if (requestedSignal !== null) controller.close();
          else controller.error(error);
        }
      },
      async cancel() { await iterator.return?.(); },
    });
  };
  const stdin = new WritableStream<Uint8Array>({
    write(chunk) { stream.write(chunk); },
    close() { stream.end(); },
    abort() { stream.end(); },
  });
  const exited = stream.wait().then(
    (code) => ({ code, signal: null }),
    (error: unknown) => {
      if (requestedSignal !== null) return { code: null, signal: requestedSignal };
      throw error;
    },
  );
  void exited.catch(() => undefined);
  return {
    stdin,
    stdout: readable(stream.stdout),
    stderr: readable(stream.stderr),
    exited,
    async kill(signal = "SIGTERM") {
      // Cancelling the call makes the machine stop the process group
      // (SIGTERM, then SIGKILL after a short grace period).
      requestedSignal ??= signal;
      stream.close();
    },
  };
}

// ── Allocation ─────────────────────────────────────────────────────────

/** `apt-get` and `apt` through `sudo` for the unprivileged user, so the
 * Environment's `packages.apt` and an agent's own installs work. */
const APT_SHIM = '#!/bin/sh\nif [ "$(id -u)" = 0 ]; then exec "/usr/bin/$(basename "$0")" "$@"; fi\nexec sudo -n -E "/usr/bin/$(basename "$0")" "$@"\n';

/** Directories the host writes into without sudo: the workspace, the
 * platform root, Session outputs and Memory Stores. The machine runs
 * commands as an unprivileged user, so they are created and handed over. */
export const PREPARED_DIRECTORIES = [
  DEFAULT_WORKSPACE_ROOT,
  PLATFORM_ROOT,
  SESSION_OUTPUTS_PATH,
  "/mnt/memory",
] as const;

const PREPARE_COMMAND = [
  "set -e",
  `sudo -n mkdir -p ${PREPARED_DIRECTORIES.map(shellQuote).join(" ")}`,
  `sudo -n chown "$(id -u):$(id -g)" /mnt/session ${PREPARED_DIRECTORIES.map(shellQuote).join(" ")}`,
  `printf %s ${shellQuote(APT_SHIM)} | sudo -n tee /usr/local/sbin/apt-get >/dev/null`,
  "sudo -n chmod 755 /usr/local/sbin/apt-get",
  "sudo -n ln -sf /usr/local/sbin/apt-get /usr/local/sbin/apt",
].join("; ");

export function machineName(prefix: string): string {
  return `${prefix}${randomBytes(6).toString("hex")}`;
}

export function newClient(sdk: BoxdSdkModule, options: Pick<BoxdSandboxOptions, "apiKey" | "region">): BoxdClient {
  return new sdk.Boxd({ apiKey: options.apiKey, ...(options.region ? { region: options.region } : {}) });
}

export async function createBoxdSandbox(
  sdk: BoxdSdkModule,
  ctx: SandboxFactoryContext,
  env: SandboxFactoryEnv,
): Promise<BoxdSandbox> {
  const options = optionsFromEnvironment(env);
  const client = newClient(sdk, options);
  return createMachine(client, (error) => error instanceof sdk.NotFoundError, options, {
    // An Environment-selected catalog image is a boxd snapshot name here.
    snapshot: ctx.image?.reference ?? options.snapshot,
    labels: sessionLabels(ctx),
    ownsClient: true,
  });
}

/** Creates one isolated machine, waits until it runs commands and prepares
 * it. On any failure the machine is deleted (and an owned client closed). */
export async function createMachine(
  client: BoxdClient,
  isNotFound: (error: unknown) => boolean,
  options: BoxdSandboxOptions,
  machineOptions: {
    snapshot: string | undefined;
    labels: Record<string, string>;
    ownsClient: boolean;
  },
): Promise<BoxdSandbox> {
  const { snapshot, ownsClient } = machineOptions;
  if (snapshot !== undefined && options.vcpu !== undefined) {
    if (ownsClient) await client.close().catch(() => undefined);
    throw new Error("BOXD_VCPU cannot be combined with a snapshot: a machine keeps its snapshot's size");
  }
  const name = machineName(options.namePrefix);
  const config: Record<string, unknown> = {
    // A long, quiet command must not be paused for inactivity mid-turn.
    autoSuspendTimeout: 0,
    // Commands reach the machine through the API; nothing needs SSH.
    ssh: false,
    ...(snapshot === undefined && options.vcpu !== undefined ? { vcpu: options.vcpu } : {}),
  };
  let machine: { id: string; name: string };
  try {
    machine = await client.machines.create({
      name,
      ...(options.org ? { org: options.org } : {}),
      ...(snapshot !== undefined ? { fromSnapshot: snapshot } : {}),
      isolated: true,
      labels: { ...options.labels, ...machineOptions.labels, [BOXD_MACHINE_LABEL]: name },
      config,
    });
  } catch (error) {
    if (ownsClient) await client.close().catch(() => undefined);
    throw new Error(`boxd create failed: ${messageOf(error)}`, { cause: error });
  }
  const sandbox = new BoxdSandbox(client, machine.id, machine.name, options, isNotFound, DEFAULT_WORKSPACE_ROOT, ownsClient);
  try {
    // One deadline for readiness and preparation, enforced here as well:
    // a call that never answers must not hold the factory forever.
    await withDeadline(options.readyTimeoutMs, `not ready within ${options.readyTimeoutMs}ms`, async () => {
      await client.machines.waitUntilReady(machine.id, { timeout: options.readyTimeoutMs });
      const prepared = await client.machines.exec(machine.id, { command: PREPARE_COMMAND, cwd: "/", timeout: 30_000 });
      if (prepared.exitCode !== 0) {
        throw new Error(`could not prepare ${DEFAULT_WORKSPACE_ROOT} (exit ${prepared.exitCode}): ${prepared.stderr.trim()}`);
      }
    });
    return sandbox;
  } catch (error) {
    // Never leave a machine behind for a sandbox nobody received. If the
    // delete fails too, say so: the machine still exists.
    let cleanup = "";
    await sandbox.destroy().catch((deleteError: unknown) => {
      cleanup = `; deleting it failed (${messageOf(deleteError)}), delete machine ${machine.id} by hand`;
    });
    throw new Error(`boxd machine ${machine.id} did not become ready: ${messageOf(error)}${cleanup}`, { cause: error });
  }
}

async function withDeadline<T>(ms: number, message: string, run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** A factory over a given SDK loader (tests pass a fake module). */
export function createBoxdSandboxFactory(load: () => Promise<BoxdSdkModule> = loadSdk): SandboxFactory {
  return Object.assign(
    async (ctx: SandboxFactoryContext, env: SandboxFactoryEnv) => {
      // Configuration errors come first, so they never depend on the SDK.
      optionsFromEnvironment(env);
      return createBoxdSandbox(await load(), ctx, env);
    },
    // Every call creates a new machine with a unique name.
    { capabilities: { allocationIsolation: true } },
  );
}

export const sandboxFactory: SandboxFactory = createBoxdSandboxFactory();
