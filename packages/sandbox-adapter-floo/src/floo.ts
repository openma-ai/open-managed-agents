// Floo sandbox adapter: speaks Floo's sandbox wire directly over HTTPS, the
// same protocol the official Python SDK (`floo-sandbox` on PyPI) uses. There
// is no JavaScript SDK, so this client is intentionally small: one POST per
// call to `/v1/sandbox/<call>`, a JSON line of arguments followed by the raw
// bytes the call carries, and an answer in the same shape.
//
// A Floo sandbox's files live in a workspace that needs no machine; a
// micro-VM attaches while a command runs and detaches when idle, keeping the
// sandbox's files, env and id between machines. Sandboxes here are created
// `persistent` (pause/resume in place) with memory snapshots enabled
// (checkpoint/restore and environment snapshots).
import { Buffer } from "node:buffer";
import {
  DEFAULT_WORKSPACE_ROOT,
  type FullHarnessSandboxPort,
  type ProcessHandle,
  type SandboxCheckpointHandle,
  type SandboxCheckpointKind,
  type SandboxDuplexProcess,
  type SandboxDuplexProcessSpec,
  type SandboxFactoryEnv,
  type SandboxManagedProcessHandle,
  type SandboxManagedProcessSpec,
  type SandboxRuntimeCapabilities,
  type SandboxRuntimeHandle,
  type SandboxRuntimeStatus,
} from "@open-managed-agents/sandbox";
import { startManagedProcessViaDuplex } from "@open-managed-agents/sandbox-port-kit/managed-process";

export interface FlooOptions {
  apiKey: string;
  /** Floo API base URL. Default `https://api.getfloo.com`. */
  apiUrl?: string;
  /** Org the calls act in (`X-Floo-Org-Id`); needed for a person's key. */
  orgId?: string;
  /** Floo app sandboxes are created under. Default `open-managed-agents`. */
  appName?: string;
  /** Default image: a registry reference, a Dockerfile, or a snapshot `im-…` id. */
  imageRef?: string;
  /** Injectable fetch, for tests. */
  fetch?: typeof fetch;
}

export class FlooApiError extends Error {
  override readonly name = "FlooApiError";
  constructor(
    message: string,
    readonly status: number,
    /** The error type Floo raised, e.g. `NotFoundError`, when it sent one. */
    readonly raised?: string,
  ) {
    super(message);
  }
  get notFound(): boolean {
    return this.status === 404 || this.raised === "NotFoundError";
  }
}

const WIRE_VERSION = "1";
const OUTPUT_WAIT_SECONDS = 20;
const textDecoder = new TextDecoder();

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function optionsFromEnvironment(env: SandboxFactoryEnv): FlooOptions {
  const apiKey = nonEmpty(env.FLOO_KEY) ?? nonEmpty(env.FLOO_API_KEY);
  if (!apiKey) {
    throw new TypeError("SANDBOX_PROVIDER=floo requires FLOO_KEY (a Floo API key)");
  }
  const apiUrl = nonEmpty(env.FLOO_API_URL) ?? "https://api.getfloo.com";
  const url = new URL(apiUrl);
  const local = ["127.0.0.1", "::1", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new TypeError(`FLOO_API_URL must be HTTPS (or HTTP on this machine): ${apiUrl}`);
  }
  return {
    apiKey,
    apiUrl: apiUrl.replace(/\/+$/u, ""),
    orgId: nonEmpty(env.FLOO_ORG_ID),
    appName: nonEmpty(env.FLOO_APP) ?? "open-managed-agents",
    imageRef: nonEmpty(env.FLOO_IMAGE) ?? nonEmpty(env.SANDBOX_IMAGE),
  };
}

interface Answer {
  fields: Record<string, unknown>;
  payload: Uint8Array;
}

export class FlooClient {
  private appId: Promise<string> | undefined;

  constructor(readonly options: FlooOptions) {}

  /** One wire call: POST the JSON argument line plus payload bytes. */
  async call(
    name: string,
    args: Record<string, unknown>,
    payload: Uint8Array = new Uint8Array(),
    signal?: AbortSignal,
  ): Promise<Answer> {
    const base = (this.options.apiUrl ?? "https://api.getfloo.com").replace(/\/+$/u, "");
    const head = Buffer.from(`${JSON.stringify(args)}\n`, "utf8");
    const doFetch = this.options.fetch ?? fetch;
    let response: Response;
    try {
      response = await doFetch(`${base}/v1/sandbox/${name}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          "Content-Type": "application/octet-stream",
          "Floo-Sandbox-Wire": WIRE_VERSION,
          ...(this.options.orgId ? { "X-Floo-Org-Id": this.options.orgId } : {}),
        },
        body: Buffer.concat([head, payload]),
        signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new FlooApiError(
        `Floo sandbox call ${name} did not reach Floo: ${error instanceof Error ? error.message : String(error)}`,
        0,
      );
    }
    const body = new Uint8Array(await response.arrayBuffer());
    const newline = body.indexOf(0x0a);
    let fields: Record<string, unknown> = {};
    if (newline >= 0) {
      try {
        fields = JSON.parse(textDecoder.decode(body.subarray(0, newline))) as Record<string, unknown>;
      } catch {
        fields = {};
      }
    }
    const answerPayload = newline >= 0 ? body.subarray(newline + 1) : body;
    const raised = fields.error as { raised?: string; message?: string; errno?: number } | undefined;
    if (!response.ok || raised) {
      throw new FlooApiError(
        raised?.message ?? `Floo sandbox call ${name} failed with HTTP ${response.status}`,
        response.status,
        raised?.raised,
      );
    }
    return { fields, payload: answerPayload };
  }

  /** The Floo app sandboxes are created under, created on first use. */
  async app(): Promise<string> {
    this.appId ??= this.call("app", {
      name: this.options.appName ?? "open-managed-agents",
      create_if_missing: true,
    }).then(({ fields }) => String(fields.app_id));
    return this.appId;
  }
}

/** Image argument for `create`: a snapshot id, a Dockerfile, or a registry ref. */
export function imageFields(imageRef: string): Record<string, string> {
  if (/^im-[A-Za-z0-9_-]+$/u.test(imageRef)) return { image_id: imageRef };
  if (/^\s*(FROM|RUN|COPY|ADD|ENV|WORKDIR|CMD|ENTRYPOINT)\b/mu.test(imageRef)) {
    return { dockerfile: imageRef.endsWith("\n") ? imageRef : `${imageRef}\n` };
  }
  return { dockerfile: `FROM ${imageRef}\n` };
}

interface Chunk {
  descriptor: 1 | 2;
  data: Uint8Array;
}

function chunksOf(answer: Answer): Chunk[] {
  const named = answer.fields.chunks;
  if (!Array.isArray(named)) throw new Error("Floo answer held no output chunks");
  const chunks: Chunk[] = [];
  let start = 0;
  for (const item of named) {
    const [descriptor, size] = item as [number, number];
    chunks.push({
      descriptor: descriptor === 2 ? 2 : 1,
      data: answer.payload.subarray(start, start + size),
    });
    start += size;
  }
  if (start !== answer.payload.length) throw new Error("Floo output chunks did not match its bytes");
  return chunks;
}

/** A command running in a Floo sandbox, fed by `output` polls. */
class FlooProcess {
  readonly id: string;
  private taken: number;
  private ended: boolean;
  private returncode: number | null;
  private readonly listeners = new Set<(chunk: Chunk | null) => void>();
  private readonly buffered: Chunk[] = [];
  private pumping: Promise<void> | undefined;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  private settle!: (result: { code: number | null; signal: string | null }) => void;

  constructor(
    private readonly client: FlooClient,
    private readonly sandboxId: string,
    started: Answer,
  ) {
    this.id = String(started.fields.process_id);
    this.taken = typeof started.fields.after === "number" ? started.fields.after : 0;
    this.ended = started.fields.ended === true;
    this.returncode = typeof started.fields.returncode === "number" ? started.fields.returncode : null;
    this.exited = new Promise((resolve) => { this.settle = resolve; });
    this.deliver(started);
    if (this.ended) this.finish();
    else void this.pump();
  }

  private deliver(answer: Answer): void {
    const chunks = chunksOf(answer);
    this.taken = (typeof answer.fields.after === "number" ? answer.fields.after : this.taken) + chunks.length;
    for (const chunk of chunks) {
      if (this.listeners.size === 0) this.buffered.push(chunk);
      else for (const listener of this.listeners) listener(chunk);
    }
  }

  private settled = false;

  private finish(): void {
    if (this.settled) return;
    this.settled = true;
    for (const listener of this.listeners) listener(null);
    this.listeners.clear();
    this.settle({ code: this.returncode, signal: null });
    // The service drops an ended command nobody asks about; forget ours.
    void this.client.call("forget", { sandbox_id: this.sandboxId, process_id: this.id }).catch(() => undefined);
  }

  private pump(): Promise<void> {
    this.pumping ??= (async () => {
      try {
        while (!this.ended) {
          const answer = await this.client.call("output", {
            sandbox_id: this.sandboxId,
            process_id: this.id,
            after: this.taken,
            seconds: OUTPUT_WAIT_SECONDS,
          });
          this.deliver(answer);
          this.ended = answer.fields.ended === true;
          if (typeof answer.fields.returncode === "number") this.returncode = answer.fields.returncode;
        }
      } catch {
        this.ended = true; // lost: no exit code
      }
      this.finish();
    })();
    return this.pumping;
  }

  /** Subscribe to chunks; buffered chunks replay first. `null` means ended. */
  onChunk(listener: (chunk: Chunk | null) => void): void {
    for (const chunk of this.buffered.splice(0)) listener(chunk);
    if (this.settled) listener(null);
    else this.listeners.add(listener);
  }

  async collect(): Promise<{ stdout: Uint8Array; stderr: Uint8Array; exitCode: number }> {
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    this.onChunk((chunk) => {
      if (chunk) (chunk.descriptor === 1 ? stdout : stderr).push(chunk.data);
    });
    const { code } = await this.exited;
    return {
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr),
      exitCode: code ?? 1,
    };
  }

  async writeStdin(data: Uint8Array, end: boolean): Promise<void> {
    await this.client.call(
      "stdin",
      { sandbox_id: this.sandboxId, process_id: this.id, end },
      data,
    ).catch((error: unknown) => {
      if (!(error instanceof FlooApiError && error.notFound)) throw error;
    });
  }

  async kill(): Promise<void> {
    await this.client.call("kill", { sandbox_id: this.sandboxId, process_id: this.id })
      .catch((error: unknown) => {
        if (!(error instanceof FlooApiError && error.notFound)) throw error;
      });
  }
}

export class FlooSandbox implements FullHarnessSandboxPort {
  private readonly env: Record<string, string> = {};
  private readonly secrets: { prefix: string; values: Record<string, string> }[] = [];
  private destroyed = false;
  readonly workspaceRoot = DEFAULT_WORKSPACE_ROOT;

  constructor(
    readonly client: FlooClient,
    readonly id: string,
  ) {}

  private assertAlive(): void {
    if (this.destroyed) throw new Error("Floo sandbox has been destroyed");
  }

  runtimeHandle(): SandboxRuntimeHandle {
    return { provider: "floo", runtimeId: this.id };
  }

  runtimeCapabilities(): SandboxRuntimeCapabilities {
    return { lease: false, suspend: ["memory"], checkpoint: ["memory", "filesystem"] };
  }

  async status(): Promise<SandboxRuntimeStatus> {
    if (this.destroyed) return "stopped";
    try {
      const { fields } = await this.client.call("wait", { sandbox_id: this.id, seconds: 0 });
      return fields.exit_code === null || fields.exit_code === undefined ? "running" : "stopped";
    } catch (error) {
      if (error instanceof FlooApiError && error.notFound) return "stopped";
      return "unknown";
    }
  }

  /** Floo sandboxes have no idle reclaim to renew: files persist while the
   * machine detaches. Liveness is the check. */
  async renewLease(_input: { ttlMs: number }): Promise<void> {
    if ((await this.status()) === "stopped") throw new Error(`Floo sandbox ${this.id} is gone`);
  }

  async suspend(_input: { kind: SandboxCheckpointKind }): Promise<SandboxCheckpointHandle> {
    this.assertAlive();
    await this.client.call("pause", { sandbox_id: this.id });
    return {
      provider: "floo",
      checkpointId: this.id,
      sourceRuntimeId: this.id,
      kind: "memory",
      scope: "runtime",
    };
  }

  async resume(checkpoint: SandboxCheckpointHandle): Promise<void> {
    if (checkpoint.provider !== "floo" || checkpoint.sourceRuntimeId !== this.id) {
      throw new Error("Floo runtime can only resume its own paused checkpoint");
    }
    await this.client.call("resume", { sandbox_id: this.id });
  }

  async checkpoint(input: {
    kind: SandboxCheckpointKind;
    name?: string;
  }): Promise<SandboxCheckpointHandle> {
    this.assertAlive();
    if (input.kind === "filesystem") {
      const { fields } = await this.client.call("snapshot", { sandbox_id: this.id, ttl: null });
      return {
        provider: "floo",
        checkpointId: String(fields.image_id),
        sourceRuntimeId: this.id,
        kind: "filesystem",
        scope: "portable",
      };
    }
    const { fields } = await this.client.call("snapshot_memory", { sandbox_id: this.id });
    return {
      provider: "floo",
      checkpointId: String(fields.snapshot_id),
      sourceRuntimeId: this.id,
      kind: "memory",
      scope: "portable",
    };
  }

  async resolveWorkspaceRoot(): Promise<string> {
    return this.workspaceRoot;
  }

  async setEnvVars(envVars: Record<string, string>): Promise<void> {
    Object.assign(this.env, envVars);
  }

  registerCommandSecrets(prefix: string, values: Record<string, string>): void {
    this.secrets.push({ prefix, values });
  }

  commandEnv(command: string, extra?: Record<string, string | undefined>): Record<string, string> {
    const result: Record<string, string> = { ...this.env };
    for (const item of this.secrets) {
      if (command.startsWith(item.prefix)) Object.assign(result, item.values);
    }
    for (const [key, value] of Object.entries(extra ?? {})) {
      if (value !== undefined) result[key] = value;
    }
    return result;
  }

  private resolvePath(path: string): string {
    return path.startsWith("/") ? path : `${this.workspaceRoot}/${path}`;
  }

  async runProcess(
    args: string[],
    opts?: { cwd?: string | null; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<FlooProcess> {
    this.assertAlive();
    const started = await this.client.call("run", {
      sandbox_id: this.id,
      args,
      workdir: opts?.cwd === null ? null : (opts?.cwd ?? this.workspaceRoot),
      env: opts?.env ?? {},
      timeout: opts?.timeoutMs === undefined ? null : opts.timeoutMs / 1000,
    });
    return new FlooProcess(this.client, this.id, started);
  }

  async execRaw(
    program: string,
    args: string[],
    opts?: { cwd?: string | null; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<{ stdout: Uint8Array; stderr: Uint8Array; exitCode: number }> {
    const proc = await this.runProcess([program, ...args], opts);
    return proc.collect();
  }

  async exec(command: string, timeout?: number): Promise<string> {
    const result = await this.execRaw("/bin/sh", ["-c", command], {
      env: this.commandEnv(command),
      timeoutMs: timeout,
    });
    const stdout = textDecoder.decode(result.stdout);
    const stderr = textDecoder.decode(result.stderr);
    const combined = (
      stdout + (stderr ? `${stdout && !stdout.endsWith("\n") ? "\n" : ""}${stderr}` : "")
    ).trimEnd();
    return combined + (result.exitCode ? `\n[exit ${result.exitCode}]` : "");
  }

  async startProcess(command: string): Promise<ProcessHandle> {
    const proc = await this.runProcess(["/bin/sh", "-c", command], {
      env: this.commandEnv(command),
    });
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    let done = false;
    proc.onChunk((chunk) => {
      if (!chunk) done = true;
      else (chunk.descriptor === 1 ? stdout : stderr).push(chunk.data);
    });
    return {
      id: proc.id,
      pid: 0,
      kill: async () => { await proc.kill(); },
      getStatus: async () => (done ? "completed" : "running"),
      getLogs: async () => ({
        stdout: textDecoder.decode(Buffer.concat(stdout)),
        stderr: textDecoder.decode(Buffer.concat(stderr)),
      }),
    };
  }

  async spawnDuplexProcess(spec: SandboxDuplexProcessSpec): Promise<SandboxDuplexProcess> {
    const proc = await this.runProcess([spec.command, ...(spec.args ?? [])], {
      cwd: spec.cwd ?? this.workspaceRoot,
      env: this.commandEnv(spec.command, spec.env),
    });
    const queues: Record<1 | 2, { push: (data: Uint8Array | null) => void }> = {
      1: undefined as never,
      2: undefined as never,
    };
    const streamFor = (descriptor: 1 | 2): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          queues[descriptor] = {
            push: (data) => {
              try {
                if (data === null) controller.close();
                else controller.enqueue(data);
              } catch { /* reader gone */ }
            },
          };
        },
      });
    const stdout = streamFor(1);
    const stderr = streamFor(2);
    proc.onChunk((chunk) => {
      if (!chunk) { queues[1].push(null); queues[2].push(null); }
      else queues[chunk.descriptor].push(chunk.data);
    });
    return {
      stdin: new WritableStream<Uint8Array>({
        write: (data) => proc.writeStdin(data, false),
        close: () => proc.writeStdin(new Uint8Array(), true),
        abort: () => proc.kill(),
      }),
      stdout,
      stderr,
      kill: async () => { await proc.kill(); },
      exited: proc.exited,
      confirmSandboxGone: async () => (await this.status().catch(() => "unknown")) === "stopped",
    };
  }

  async startManagedProcess(spec: SandboxManagedProcessSpec): Promise<SandboxManagedProcessHandle> {
    return startManagedProcessViaDuplex(this, spec, { defaultCwd: this.workspaceRoot });
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    this.assertAlive();
    const { payload } = await this.client.call("read", {
      sandbox_id: this.id,
      path: this.resolvePath(path),
    });
    return payload;
  }

  async readFile(path: string): Promise<string> {
    return textDecoder.decode(await this.readFileBytes(path));
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    this.assertAlive();
    const target = this.resolvePath(path);
    await this.client.call("write", { sandbox_id: this.id, path: target, mode: null }, bytes);
    return target;
  }

  async writeFile(path: string, content: string): Promise<string> {
    return this.writeFileBytes(path, Buffer.from(content, "utf8"));
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    await this.client.call("terminate", { sandbox_id: this.id }).catch((error: unknown) => {
      if (!(error instanceof FlooApiError && error.notFound)) throw error;
    });
  }
}
