// BoxRunSandbox — REST + WebSocket adapter for BoxRun (boxlite serve).
//
// BoxRun is BoxLite's HTTP control plane. It runs as a single binary on
// any host with KVM (or macOS Hypervisor.framework) and exposes the
// underlying microVM lifecycle over REST + WebSocket. This adapter lets an OMA
// process *without* KVM access (k8s pod on a managed cluster, fly.io
// machine, etc.) get hardware-isolated sandbox execution by talking to
// a separate BoxRun instance.
//
// API surface (REST + WS → FullHarnessSandboxPort):
//   exec             → POST /boxes/{id}/exec + WS /executions/{exec_id}/attach?stdin=0 (or SSE /output)
//   spawnDuplexProcess → POST /boxes/{id}/exec + WS /executions/{exec_id}/attach (raw binary stdin,
//                      {"type":"stdin_eof"}, channel-framed [1=stdout, 2=stderr], JSON exit/error,
//                      POST /executions/{exec_id}/signal)
//   startManagedProcess → startManagedProcessViaDuplex (/usr/bin/env -i -- ...)
//   readFile*        → GET /boxes/{id}/files?path=... (tar archive)
//   writeFile*       → PUT /boxes/{id}/files?path=...&overwrite=true (tar archive)
//   suspend / resume → POST /boxes/{id}/stop | POST /boxes/{id}/start
//   destroy          → DELETE /boxes/{id}

import {
  DEFAULT_WORKSPACE_ROOT,
  LazySandboxLifecycle,
  PLATFORM_ROOT,
  SandboxGoneError,
  ensureWritableDirsCommand,
  workspaceRootFromProbe,
  type FullHarnessSandboxPort,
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
  type SandboxSessionOutputMountPort,
} from "@open-managed-agents/sandbox";
import { startManagedProcessViaDuplex } from "@open-managed-agents/sandbox-port-kit/managed-process";
import { getLogger } from "@open-managed-agents/observability";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";

export const BOXRUN_PROVIDER = "boxrun";
export const BOXRUN_DEFAULT_IMAGE = "node:22-slim";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const moduleLogger = getLogger("boxrun-sandbox");

export interface BoxRunSandboxOptions {
  /** BoxRun base URL with workspace prefix. Example:
   *  `http://boxrun:8100/v1/default`. The trailing `/boxes/...` path is
   *  appended by this adapter. */
  baseUrl: string;
  /** Container image. Default: `node:22-slim`, matches LocalSubprocess
   *  / LiteBox defaults so agent bash scripts behave the same. */
  image?: string;
  /** Optional VM resource limits — passed straight to BoxRun's
   *  CreateBoxRequest. */
  cpus?: number;
  memoryMib?: number;
  /** Optional Bearer token for BoxRun's `/oauth/tokens`-issued auth. If
   *  omitted, no Authorization header is sent (matches the default
   *  no-auth `boxlite serve` setup). */
  bearerToken?: string;
  /** Default exec timeout (s). BoxRun applies it server-side. */
  defaultTimeoutSecs?: number;
  /** Used to name the box for operator visibility — boxes named
   *  `oma-<sessionId>` are easy to spot in `boxlite list`. Optional. */
  sessionId?: string;
  /** Execution stream transport. Production BoxLite REST uses WebSocket attach. */
  executionTransport?: "websocket" | "sse";
  /** Exact physical allocation name, separate from the logical Session id. */
  name?: string;
  /** Pre-created BoxRun box ID (used by the Sandbox SDK v2 adapter). */
  existingBoxId?: string;
  /** Resolved workspace root (ADR 0016). Probed on create/attach when omitted. */
  workspaceRoot?: string;
  /** Logger. */
  logger?: { warn: (msg: string, ctx?: unknown) => void; log: (msg: string) => void };
}

export function optionsFromEnvironment(env: SandboxFactoryEnv): BoxRunSandboxOptions {
  const baseUrl = env.BOXRUN_URL?.trim();
  if (!baseUrl) {
    throw new Error(
      "SANDBOX_PROVIDER=boxrun requires BOXRUN_URL "
        + "(e.g. http://boxrun:8100/v1/default)",
    );
  }
  return {
    baseUrl,
    image: env.SANDBOX_IMAGE,
    cpus: env.BOXRUN_CPUS ? Number(env.BOXRUN_CPUS) : undefined,
    memoryMib: env.BOXRUN_MEMORY_MIB ? Number(env.BOXRUN_MEMORY_MIB) : undefined,
    bearerToken: env.BOXRUN_TOKEN,
    executionTransport: env.BOXRUN_EXEC_TRANSPORT === "sse"
      ? "sse"
      : env.BOXRUN_EXEC_TRANSPORT === "websocket" || process.env.NODE_ENV !== "test"
        ? "websocket"
        : "sse",
  };
}

export class BoxRunSandbox implements FullHarnessSandboxPort, SandboxSessionOutputMountPort {
  private readonly lifecycle: LazySandboxLifecycle<string>;
  private readonly fallbackId: string;
  private currentBoxId: string | undefined;
  private workspaceRoot: string;
  private workspaceRootResolved: boolean;
  private envVars: Record<string, string> = {};
  private commandSecrets: Array<{ prefix: string; secrets: Record<string, string> }> = [];
  private logger: NonNullable<BoxRunSandboxOptions["logger"]>;

  constructor(private opts: BoxRunSandboxOptions) {
    if (!opts.baseUrl) throw new Error("BoxRunSandbox: baseUrl required");
    this.currentBoxId = opts.existingBoxId;
    this.workspaceRoot = opts.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
    this.workspaceRootResolved = opts.workspaceRoot !== undefined;
    this.fallbackId = opts.existingBoxId ?? opts.name ?? randomUUID();
    this.logger = opts.logger ?? {
      warn: (msg) => moduleLogger.warn({}, msg),
      log: (msg) => moduleLogger.info(msg),
    };
    this.lifecycle = new LazySandboxLifecycle<string>({
      name: "BoxRunSandbox",
      create: () => (opts.existingBoxId ? Promise.resolve(opts.existingBoxId) : this.createBox()),
      destroy: (boxId) => this.deleteBox(boxId),
    });
  }

  async resolveWorkspaceRoot(): Promise<string> {
    if (!this.workspaceRootResolved && !this.currentBoxId) {
      await this.ensureBox();
    }
    return this.workspaceRoot;
  }

  /** Relative paths resolve against the workspace root, like `exec`. */
  resolvePath(path: string): string {
    return path.startsWith("/") ? path : `${this.workspaceRoot}/${path}`;
  }

  /** Probe WORKDIR without an explicit working_dir (ADR 0016). */
  async probeWorkspaceRoot(): Promise<string> {
    const probe = await this.execRaw("pwd", { cwd: null, timeoutMs: 30_000 });
    if (probe.exitCode !== 0) {
      throw new Error(`BoxRun could not resolve the working directory (exit ${probe.exitCode}): ${probe.stderr}`);
    }
    const resolved = workspaceRootFromProbe(probe.stdout);
    this.workspaceRoot = resolved;
    this.workspaceRootResolved = true;
    return resolved;
  }

  /** Probe WORKDIR and ensure workspace root, `/oma`, outputs, and memory dirs are writable. */
  async prepareWorkspace(): Promise<string> {
    const workspaceRoot = await this.probeWorkspaceRoot();
    const dirs = [...new Set([workspaceRoot, PLATFORM_ROOT, "/mnt/session/outputs", "/mnt/memory"])];
    const prep = await this.execRaw(ensureWritableDirsCommand(dirs), { cwd: null, timeoutMs: 30_000 });
    if (prep.exitCode !== 0) {
      throw new Error(`BoxRun could not prepare directories (exit ${prep.exitCode}): ${prep.stderr}`);
    }
    return workspaceRoot;
  }

  // ── Runtime Port ───────────────────────────────────────────────────────

  runtimeHandle(): SandboxRuntimeHandle {
    return { provider: BOXRUN_PROVIDER, runtimeId: this.currentBoxId ?? this.fallbackId };
  }

  runtimeCapabilities(): SandboxRuntimeCapabilities {
    return { lease: false, suspend: ["filesystem"], checkpoint: [] };
  }

  async status(): Promise<SandboxRuntimeStatus> {
    if (this.lifecycle.phase === "destroyed" || this.lifecycle.phase === "destroying") return "stopped";
    if (!this.currentBoxId) return "unknown";
    const res = await this.fetch(`/boxes/${encodeURIComponent(this.currentBoxId)}`);
    if (res.status === 404) return "stopped";
    if (!res.ok) throw new Error(`boxrun status failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { status?: string };
    const state = (body.status ?? "").toLowerCase();
    if (state === "running") return "running";
    if (state === "stopped" || state === "exited") return "suspended";
    return "unknown";
  }

  async renewLease(): Promise<void> {
    if (await this.status() === "stopped") {
      throw new SandboxGoneError("BoxRun sandbox is stopped");
    }
  }

  async suspend({ kind }: { kind: SandboxCheckpointKind }): Promise<SandboxCheckpointHandle> {
    if (kind !== "filesystem") throw new Error("BoxRun supports filesystem suspension only");
    const boxId = await this.ensureBox();
    const res = await this.fetch(`/boxes/${encodeURIComponent(boxId)}/stop`, { method: "POST" });
    if (res.status === 404) throw new SandboxGoneError(`BoxRun box ${boxId} no longer exists`);
    if (!res.ok) throw new Error(`boxrun stop failed: ${res.status} ${await res.text()}`);
    return {
      provider: BOXRUN_PROVIDER,
      checkpointId: boxId,
      sourceRuntimeId: boxId,
      kind: "filesystem",
      scope: "runtime",
    };
  }

  async resume(checkpoint: SandboxCheckpointHandle): Promise<void> {
    const boxId = await this.ensureBox();
    if (
      checkpoint.provider !== BOXRUN_PROVIDER
      || checkpoint.scope !== "runtime"
      || checkpoint.sourceRuntimeId !== boxId
    ) {
      throw new Error("BoxRun runtime can only resume its own retained checkpoint");
    }
    const res = await this.fetch(`/boxes/${encodeURIComponent(boxId)}/start`, { method: "POST" });
    if (res.status === 404) throw new SandboxGoneError(`BoxRun box ${boxId} no longer exists`);
    if (!res.ok) throw new Error(`boxrun start failed: ${res.status} ${await res.text()}`);
  }

  async checkpoint(): Promise<SandboxCheckpointHandle> {
    throw new Error("BoxRun adapter does not take live portable checkpoints");
  }

  // ── core API ─────────────────────────────────────────────────────────

  async execRaw(
    command: string,
    options: { stdin?: string; timeoutMs?: number; cwd?: string | null } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const boxId = await this.ensureBox();
    const wireCommand = options.stdin === undefined
      ? command
      : `printf '%s' '${Buffer.from(options.stdin, "utf8").toString("base64")}' | base64 -d | /bin/sh -c '${command.replaceAll("'", "'\\''")}'`;
    const timeoutSecs = options.timeoutMs === undefined
      ? (this.opts.defaultTimeoutSecs ?? 600)
      : Math.max(1, Math.ceil(options.timeoutMs / 1_000));
    const workingDir = options.cwd === null ? undefined : (options.cwd ?? this.workspaceRoot);
    const startRes = await this.fetch(`/boxes/${boxId}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "/bin/sh",
        args: ["-c", wireCommand],
        env: this.buildEnv(command),
        ...(workingDir === undefined ? {} : { working_dir: workingDir }),
        timeout_seconds: timeoutSecs,
      }),
    });
    if (startRes.status === 404) throw new SandboxGoneError(`BoxRun box ${boxId} no longer exists`);
    if (!startRes.ok) {
      throw new Error(`boxrun exec start failed: ${startRes.status} ${await startRes.text()}`);
    }
    const { execution_id: execId } = (await startRes.json()) as { execution_id: string };
    const collected = this.opts.executionTransport === "websocket"
      ? await this.collectViaWebSocket(boxId, execId, timeoutSecs)
      : await this.collectViaSse(boxId, execId);
    return {
      exitCode: collected.exitCode ?? 1,
      stdout: collected.stdout,
      stderr: collected.stderr,
    };
  }

  async exec(command: string, timeout?: number): Promise<string> {
    const boxId = await this.ensureBox();
    // Run via /bin/sh -c so agent's pipe / && / && commands work
    // unchanged. The BoxRun ExecRequest takes command + args; we wrap.
    const startRes = await this.fetch(`/boxes/${boxId}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "/bin/sh",
        args: ["-c", command],
        env: this.buildEnv(command),
        working_dir: this.workspaceRoot,
        timeout_seconds: (timeout ?? this.opts.defaultTimeoutSecs ?? 600),
      }),
    });
    if (!startRes.ok) {
      throw new Error(`boxrun exec start failed: ${startRes.status} ${await startRes.text()}`);
    }
    const { execution_id: execId } = (await startRes.json()) as { execution_id: string };

    const collected = this.opts.executionTransport === "websocket"
      ? await this.collectViaWebSocket(boxId, execId, timeout)
      : await this.collectViaSse(boxId, execId);
    return formatExecResult(collected.exitCode, collected.stdout, collected.stderr);
  }

  private async collectViaSse(
    boxId: string,
    execId: string,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    const outRes = await this.fetch(
      `/boxes/${boxId}/executions/${execId}/output`,
      { headers: { Accept: "text/event-stream" } },
    );
    if (!outRes.ok || !outRes.body) {
      throw new Error(`boxrun exec stream failed: ${outRes.status}`);
    }

    let stdout = "";
    let stderr = "";
    let exitCode: number | null = null;
    const reader = outRes.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = parseSseBlock(block);
        if (!ev) continue;
        if (ev.type === "stdout" || ev.type === "stderr") {
          const data = base64Decode(String(ev.payload.data ?? ""));
          if (ev.type === "stdout") stdout += data;
          else stderr += data;
        } else if (ev.type === "exit") {
          exitCode = (ev.payload.exit_code as number | undefined) ?? null;
        }
      }
    }
    return { exitCode, stdout, stderr };
  }

  private collectViaWebSocket(
    boxId: string,
    execId: string,
    timeout?: number,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    const base = this.opts.baseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:").replace(/\/$/, "");
    const url = `${base}/boxes/${encodeURIComponent(boxId)}/executions/${encodeURIComponent(execId)}/attach?stdin=0`;
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        headers: this.opts.bearerToken
          ? { authorization: `Bearer ${this.opts.bearerToken}` }
          : undefined,
      });
      let stdout = "";
      let stderr = "";
      let exitCode: number | null = null;
      let settled = false;
      const timeoutSecs = timeout ?? this.opts.defaultTimeoutSecs ?? 600;
      const timer = setTimeout(() => {
        socket.terminate();
        finish(new Error(`boxrun exec attach timed out after ${timeoutSecs}s`));
      }, timeoutSecs * 1000 + 5_000);
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          socket.terminate();
          reject(error);
        } else {
          socket.close();
          resolve({ exitCode, stdout, stderr });
        }
      };
      socket.on("message", (data, isBinary) => {
        if (isBinary) {
          const bytes = Buffer.from(data as Uint8Array);
          if (bytes.length < 1) return;
          const text = bytes.subarray(1).toString("utf8");
          if (bytes[0] === 1) stdout += text;
          else if (bytes[0] === 2) stderr += text;
          return;
        }
        let frame: { type?: string; exit_code?: number; message?: string };
        try {
          frame = JSON.parse(String(data)) as typeof frame;
        } catch {
          finish(new Error("boxrun exec attach returned invalid control frame"));
          return;
        }
        if (frame.type === "exit") {
          exitCode = frame.exit_code ?? null;
          finish();
        } else if (frame.type === "error") {
          finish(new Error(`boxrun exec attach failed: ${frame.message ?? "unknown error"}`));
        }
      });
      socket.on("error", (error) => finish(error));
      socket.on("close", () => finish(new Error("boxrun exec attach closed before exit")));
    });
  }

  async spawnDuplexProcess(spec: SandboxDuplexProcessSpec): Promise<SandboxDuplexProcess> {
    const boxId = await this.ensureBox();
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

    const startRes = await this.fetch(`/boxes/${encodeURIComponent(boxId)}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command,
        args,
        env: mergedEnv,
        working_dir: spec.cwd ?? this.workspaceRoot,
        tty: false,
      }),
    });
    if (startRes.status === 404) throw new SandboxGoneError(`BoxRun box ${boxId} no longer exists`);
    if (!startRes.ok) {
      throw new Error(`boxrun duplex start failed: ${startRes.status} ${await startRes.text()}`);
    }
    const { execution_id: execId } = (await startRes.json()) as { execution_id: string };
    const wsBase = this.opts.baseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:").replace(/\/$/, "");
    const url = `${wsBase}/boxes/${encodeURIComponent(boxId)}/executions/${encodeURIComponent(execId)}/attach`;

    const socket = new WebSocket(url, {
      headers: this.opts.bearerToken
        ? { authorization: `Bearer ${this.opts.bearerToken}` }
        : undefined,
    });

    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    let stderrController!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(controller) { stdoutController = controller; } });
    const stderr = new ReadableStream<Uint8Array>({ start(controller) { stderrController = controller; } });

    let settled = false;
    let opened = false;
    let requestedSignal: "SIGTERM" | "SIGKILL" | null = null;
    let resolveExited!: (result: { code: number | null; signal: string | null }) => void;
    let rejectExited!: (error: Error) => void;
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      resolveExited = resolve;
      rejectExited = reject;
    });
    void exited.catch(() => undefined);

    const finish = (outcome: { code: number | null; signal: string | null } | Error) => {
      if (settled) return;
      settled = true;
      for (const controller of [stdoutController, stderrController]) {
        try {
          if (outcome instanceof Error) controller.error(outcome);
          else controller.close();
        } catch {
          // Stream already cancelled by consumer.
        }
      }
      if (outcome instanceof Error) {
        socket.terminate();
        rejectExited(outcome);
      } else {
        socket.close();
        resolveExited(outcome);
      }
    };

    // Attach frame/close handlers BEFORE awaiting open so fast-exiting commands
    // never lose messages delivered in the same tick as the WebSocket handshake.
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        const bytes = Buffer.from(data as Uint8Array);
        if (bytes.length < 1) return;
        const payload = new Uint8Array(bytes.subarray(1));
        if (bytes[0] === 1) stdoutController.enqueue(payload);
        else if (bytes[0] === 2) stderrController.enqueue(payload);
        return;
      }
      let frame: { type?: string; exit_code?: number; message?: string };
      try {
        frame = JSON.parse(String(data)) as typeof frame;
      } catch {
        finish(new Error("boxrun duplex attach returned invalid control frame"));
        return;
      }
      if (frame.type === "exit") {
        finish(
          requestedSignal !== null
            ? { code: null, signal: requestedSignal }
            : { code: frame.exit_code ?? null, signal: null },
        );
      } else if (frame.type === "error") {
        finish(new Error(`boxrun duplex attach failed: ${frame.message ?? "unknown error"}`));
      }
    });
    socket.on("close", () => {
      if (!opened) return;
      if (requestedSignal !== null) finish({ code: null, signal: requestedSignal });
      else finish(new Error("boxrun duplex attach closed before exit"));
    });

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        opened = true;
        socket.off("error", onError);
        socket.on("error", finish);
        resolve();
      };
      const onError = (error: Error) => {
        socket.off("open", onOpen);
        reject(error);
      };
      socket.once("open", onOpen);
      socket.once("error", onError);
    });

    const sendFrame = (payload: Buffer | string, binary: boolean) =>
      new Promise<void>((resolve, reject) => {
        socket.send(payload, { binary }, (error) => (error ? reject(error) : resolve()));
      });

    const signalExecution = async (signal: "SIGTERM" | "SIGKILL") => {
      requestedSignal ??= signal;
      await this.fetch(
        `/boxes/${encodeURIComponent(boxId)}/executions/${encodeURIComponent(execId)}/signal`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ signal: signal === "SIGKILL" ? 9 : 15 }),
        },
      ).catch(() => undefined);
    };

    return {
      stdin: new WritableStream<Uint8Array>({
        async write(chunk) {
          await sendFrame(Buffer.from(chunk), true);
        },
        async close() {
          await sendFrame(JSON.stringify({ type: "stdin_eof" }), false);
        },
        async abort() {
          await signalExecution("SIGKILL");
        },
      }),
      stdout,
      stderr,
      exited,
      async kill(signal = "SIGTERM") {
        await signalExecution(signal);
      },
      confirmSandboxGone: async () => (await this.status()) === "stopped",
    };
  }

  async startManagedProcess(spec: SandboxManagedProcessSpec): Promise<SandboxManagedProcessHandle> {
    this.lifecycle.assertNotDestroyed();
    return startManagedProcessViaDuplex(this, spec, { idPrefix: BOXRUN_PROVIDER, defaultCwd: await this.resolveWorkspaceRoot() });
  }

  async readFile(path: string): Promise<string> {
    const boxId = await this.ensureBox();
    const target = this.resolvePath(path);
    const res = await this.fetch(
      `/boxes/${boxId}/files?path=${encodeURIComponent(target)}`,
      { headers: { Accept: "application/x-tar" } },
    );
    if (!res.ok) {
      throw new Error(`boxrun readFile ${target} failed: ${res.status}`);
    }
    const tarBytes = new Uint8Array(await res.arrayBuffer());
    const fileBytes = extractFirstRegularFile(tarBytes);
    return new TextDecoder().decode(fileBytes);
  }

  async writeFile(path: string, content: string): Promise<string> {
    return this.writeFileBytes(path, new TextEncoder().encode(content));
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    const boxId = await this.ensureBox();
    const target = this.resolvePath(path);
    const { dir, name } = tarUploadTarget(target);
    const tar = packSingleFileTar(name, bytes);
    const res = await this.fetch(
      `/boxes/${boxId}/files?path=${encodeURIComponent(dir)}&overwrite=true`,
      {
        method: "PUT",
        headers: { "content-type": "application/x-tar" },
        body: tar,
      },
    );
    if (!res.ok) {
      throw new Error(`boxrun writeFile ${target} failed: ${res.status} ${await res.text()}`);
    }
    return target;
  }

  async setEnvVars(envVars: Record<string, string>): Promise<void> {
    this.envVars = { ...this.envVars, ...envVars };
  }

  registerCommandSecrets(commandPrefix: string, secrets: Record<string, string>): void {
    this.commandSecrets.push({ prefix: commandPrefix, secrets });
  }

  async mountMemoryStore(_opts: {
    storeName: string;
    storeId: string;
    readOnly: boolean;
  }): Promise<void> {
    throw new Error(
      "BoxRunSandbox.mountMemoryStore: not supported — BoxRun's HTTP API has no " +
      "mount primitive. Use a custom box image with s3fs preinstalled, or " +
      "switch to SANDBOX_PROVIDER=daytona / litebox for managed mounts.",
    );
  }

  sessionOutputMountCapabilities(): { durability: "best_effort" } {
    return { durability: "best_effort" };
  }

  async mountSessionOutputs(_opts: {
    tenantId: string;
    sessionId: string;
  }): Promise<void> {
    await this.exec("mkdir -p /mnt/session/outputs");
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    const boxId = await this.ensureBox();
    const target = this.resolvePath(path);
    const res = await this.fetch(
      `/boxes/${boxId}/files?path=${encodeURIComponent(target)}`,
      { headers: { Accept: "application/x-tar" } },
    );
    if (!res.ok) {
      throw new Error(`boxrun readFileBytes ${target} failed: ${res.status}`);
    }
    const tarBytes = new Uint8Array(await res.arrayBuffer());
    return extractFirstRegularFile(tarBytes);
  }

  async destroy(): Promise<void> {
    await this.lifecycle.destroy();
  }

  // ── helpers ──────────────────────────────────────────────────────────

  private ensureBox(): Promise<string> {
    return this.lifecycle.ensure();
  }

  private buildEnv(command: string): Record<string, string> {
    const out: Record<string, string> = { ...this.envVars };
    const normalized = command.trimStart().replace(/^\(\s*/u, "");
    for (const { prefix, secrets } of this.commandSecrets) {
      if (normalized.startsWith(prefix)) Object.assign(out, secrets);
    }
    return out;
  }

  private async deleteBox(boxId: string): Promise<void> {
    try {
      const res = await this.fetch(`/boxes/${boxId}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        this.logger.warn(`boxrun destroy non-OK: ${res.status} ${await res.text()}`);
      }
    } catch (err) {
      this.logger.warn(`boxrun destroy error: ${(err as Error).message}`);
    }
  }

  private async createBox(): Promise<string> {
    const body: Record<string, unknown> = {
      image: this.opts.image ?? BOXRUN_DEFAULT_IMAGE,
    };
    if (this.opts.name !== undefined) body.name = this.opts.name;
    else if (this.opts.sessionId) body.name = `oma-${this.opts.sessionId.slice(0, 30)}`;
    if (this.opts.cpus) body.cpus = this.opts.cpus;
    if (this.opts.memoryMib) body.memory_mib = this.opts.memoryMib;
    const res = await this.fetch(`/boxes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`boxrun create failed: ${res.status} ${await res.text()}`);
    }
    const box = (await res.json()) as { box_id: string };
    this.currentBoxId = box.box_id;
    if (this.lifecycle.phase === "destroying" || this.lifecycle.phase === "destroyed") {
      return box.box_id;
    }
    try {
      await this.prepareBoxWorkspace(box.box_id);
    } catch (error) {
      this.currentBoxId = undefined;
      await this.deleteBox(box.box_id);
      throw error;
    }
    this.logger.log(`box created ${box.box_id} (${body.image})`);
    return box.box_id;
  }

  private async execOnBox(
    boxId: string,
    command: string,
    timeoutSecs = 30,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const startRes = await this.fetch(`/boxes/${boxId}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "/bin/sh",
        args: ["-c", command],
        env: {},
        timeout_seconds: timeoutSecs,
      }),
    });
    if (!startRes.ok) {
      throw new Error(`boxrun exec start failed: ${startRes.status} ${await startRes.text()}`);
    }
    const { execution_id: execId } = (await startRes.json()) as { execution_id: string };
    const collected = this.opts.executionTransport === "websocket"
      ? await this.collectViaWebSocket(boxId, execId, timeoutSecs)
      : await this.collectViaSse(boxId, execId);
    return { exitCode: collected.exitCode ?? 1, stdout: collected.stdout, stderr: collected.stderr };
  }

  private async prepareBoxWorkspace(boxId: string): Promise<void> {
    if (this.workspaceRootResolved) return;
    const probe = await this.execOnBox(boxId, "pwd", 30);
    if (probe.exitCode !== 0) {
      throw new Error(`BoxRun could not resolve the working directory (exit ${probe.exitCode}): ${probe.stderr}`);
    }
    const workspaceRoot = workspaceRootFromProbe(probe.stdout);
    const dirs = [...new Set([workspaceRoot, PLATFORM_ROOT, "/mnt/session/outputs", "/mnt/memory"])];
    const prep = await this.execOnBox(boxId, ensureWritableDirsCommand(dirs), 30);
    if (prep.exitCode !== 0) {
      throw new Error(`BoxRun could not prepare directories (exit ${prep.exitCode}): ${prep.stderr}`);
    }
    this.workspaceRoot = workspaceRoot;
    this.workspaceRootResolved = true;
  }

  private fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const url = `${this.opts.baseUrl.replace(/\/$/, "")}${path}`;
    const headers = new Headers(init.headers);
    if (this.opts.bearerToken) {
      headers.set("Authorization", `Bearer ${this.opts.bearerToken}`);
    }
    return globalThis.fetch(url, { ...init, headers });
  }
}

// ── tiny tar helpers (no dep) ────────────────────────────────────────

interface SseEvent {
  type: string;
  payload: Record<string, unknown>;
}

function parseSseBlock(block: string): SseEvent | null {
  let type = "message";
  let dataStr = "";
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) type = line.slice(6).trim();
    else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
  }
  if (!dataStr) return null;
  try {
    return { type, payload: JSON.parse(dataStr) };
  } catch {
    return null;
  }
}

function base64Decode(s: string): string {
  return Buffer.from(s, "base64").toString("utf-8");
}

function formatExecResult(exitCode: number | null, stdout: string, stderr: string): string {
  let result = `exit=${exitCode ?? "?"}\n${stdout}`;
  if (stderr.trim().length > 0) result += `[stderr:${stderr}]`;
  return result;
}

function tarUploadTarget(path: string): { dir: string; name: string } {
  const slash = path.lastIndexOf("/");
  return slash >= 0
    ? { dir: path.slice(0, slash), name: path.slice(slash + 1) }
    : { dir: "/", name: path };
}

function packSingleFileTar(name: string, content: Uint8Array): Uint8Array {
  const header = new Uint8Array(512);
  const enc = new TextEncoder();
  const nameBytes = enc.encode(name).slice(0, 100);
  header.set(nameBytes, 0);
  header.set(enc.encode("0000644 "), 100);
  header.set(enc.encode("0000000 "), 108);
  header.set(enc.encode("0000000 "), 116);
  const sizeOctal = content.length.toString(8).padStart(11, "0") + "\0";
  header.set(enc.encode(sizeOctal), 124);
  const mtimeOctal = Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0";
  header.set(enc.encode(mtimeOctal), 136);
  for (let i = 148; i < 156; i++) header[i] = 32;
  header[156] = 48;
  header.set(enc.encode("ustar\0"), 257);
  header.set(enc.encode("00"), 263);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  const sumOctal = sum.toString(8).padStart(6, "0") + "\0 ";
  header.set(enc.encode(sumOctal), 148);

  const padded = Math.ceil(content.length / 512) * 512;
  const out = new Uint8Array(512 + padded + 1024);
  out.set(header, 0);
  out.set(content, 512);
  return out;
}

function extractFirstRegularFile(tar: Uint8Array): Uint8Array {
  let off = 0;
  for (let i = 0; i < 20 && off + 512 <= tar.length; i++) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const sizeStr = new TextDecoder().decode(header.subarray(124, 136)).trim().replace(/\0+$/, "");
    const size = Number.parseInt(sizeStr, 8);
    const contentSize = Number.isFinite(size) ? size : 0;
    const typeflag = header[156];
    off += 512;
    if (typeflag === 0 || typeflag === 48) {
      return tar.subarray(off, off + contentSize);
    }
    off += Math.ceil(contentSize / 512) * 512;
  }
  throw new Error("boxrun readFile: tar archive contained no regular file");
}
