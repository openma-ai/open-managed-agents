import { parseWorkProcessObservation, validWorkProcessScope, workProcessScopeKeys, type WorkProcessScope, type WorkProcessObservation } from "./work-process-observation";
import type { BlobStore } from "@open-managed-agents/blob-store/ports";
import type {
  ManagedRuntimeProviderDriverPort,
  SessionInputMaterializerPort,
} from "@open-managed-agents/runtime-resource-contract";
import {
  DEFAULT_WORKSPACE_ROOT,
  PLATFORM_ROOT,
  ensureWritableDirsCommand,
  workspaceRootFromProbe,
  type FullHarnessSandboxPort,
  type SandboxCheckpointHandle,
  type SandboxDuplexProcess,
  type SandboxDuplexProcessSpec,
  type SandboxFactoryContext,
  type SandboxFactoryEnv,
  type SandboxManagedProcessHandle,
  type SandboxManagedProcessSpec,
  type SandboxProviderPort,
  type SandboxRuntimeStatus,
} from "@open-managed-agents/sandbox";
import { startManagedProcessViaDuplex } from "@open-managed-agents/sandbox-port-kit/managed-process";

import {
  createPreinstalledRuntimeEnvironment,
  createProviderManagedRuntime,
  requireRuntimeEnvironmentArtifact,
  type ProviderManagedRuntimeProviderPort,
  type ProviderManagedRuntimeOptions,
  type ProviderRuntimeEnvironment,
} from "@open-managed-agents/managed-runtime-sandbox";

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const CLOUDFLARE_BRIDGE_PROVIDER = "cloudflare-sandbox-bridge";
const providerName = CLOUDFLARE_BRIDGE_PROVIDER;
const defaultMaxHydrateBytes = 32 * 1024 * 1024;

type BridgeFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface CloudflareBridgeProviderOptions {
  /** URL of the operator-deployed official Cloudflare Sandbox Bridge Worker. */
  baseUrl: string;
  /** SANDBOX_API_KEY configured on that Bridge. It never enters the sandbox. */
  apiKey: string;
  /** Durable storage for portable `/workspace` tar archives. */
  checkpointStore: BlobStore;
  checkpointKeyPrefix?: string;
  checkpointExcludes?: readonly string[];
  maxHydrateBytes?: number;
  fetch?: BridgeFetch;
}

export interface CloudflareBridgeManagedRuntimeOptions
  extends CloudflareBridgeProviderOptions {
  leaseTtlMs: number;
  outputStore?: BlobStore | null;
  outputKeyPrefix?: string;
  readiness?: ProviderManagedRuntimeOptions<CloudflareBridgeRuntime>["readiness"];
  runtimeEnvironment?: ProviderRuntimeEnvironment<CloudflareBridgeRuntime>;
  /** Operator-owned staging for official Session file/repository/memory inputs. */
  sessionInputs?: SessionInputMaterializerPort;
}

interface BridgeCheckpointMetadata {
  blobKey: string;
  contentHash: string;
  size: number;
}

function safePrefix(value: string | undefined): string {
  const normalized = (value ?? "cloudflare-bridge-workspaces").replace(/^\/+|\/+$/g, "");
  if (normalized === "" || normalized.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Cloudflare Bridge checkpoint prefix must be safe and non-empty");
  }
  return normalized;
}

const maxPlatformStateBytes = 1024 * 1024;
function platformStateRoute(path: string): string | null {
  if (!/^\/oma\/harness-state\/acp\/[A-Za-z0-9_-]+\/[a-z0-9-]+\/v1\/(?:session-binding|acp-session)\.json$/.test(path)) return null;
  return "/platform-state/file?path=" + encodeURIComponent(path);
}

function safeWorkspacePath(path: string, workspaceRoot: string): string {
  const absolute = path.startsWith("/") ? path : `${workspaceRoot}/${path}`;
  const normalized = absolute.replace(/\/{2,}/g, "/");
  const prefix = `${workspaceRoot}/`;
  if (!normalized.startsWith(prefix)) {
    throw new Error(`Cloudflare Bridge file paths must resolve within ${workspaceRoot}`);
  }
  const relative = normalized.slice(prefix.length);
  if (
    relative === ""
    || relative.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("Cloudflare Bridge file path is unsafe");
  }
  return relative;
}

function safeWorkspaceDirectory(path: string | undefined, workspaceRoot: string): string {
  const normalized = (path ?? workspaceRoot).replace(/\/{2,}/g, "/").replace(/\/+$/g, "");
  if (
    normalized !== workspaceRoot
    && !normalized.startsWith(`${workspaceRoot}/`)
  ) {
    throw new Error(`Cloudflare Bridge cwd must resolve within ${workspaceRoot}`);
  }
  if (normalized.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Cloudflare Bridge cwd is unsafe");
  }
  return normalized;
}

function safeOutputPath(path: string): string {
  const root = "/mnt/session/outputs/";
  if (!path.startsWith(root)) {
    throw new Error("Cloudflare Bridge non-workspace reads are limited to Session outputs");
  }
  const relative = path.slice(root.length);
  if (
    relative === ""
    || relative.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("Cloudflare Bridge Session output path is unsafe");
  }
  return path;
}

function encodeWorkspacePath(path: string, workspaceRoot: string): string {
  // The Bridge resolves `/file/<rest>` as the absolute path `/<rest>`, so the
  // workspace root segments must be kept (a bare relative path is rejected 403).
  const rootPrefix = workspaceRoot.replace(/^\/+/u, "").split("/").map(encodeURIComponent).join("/");
  return `${rootPrefix}/${safeWorkspacePath(path, workspaceRoot).split("/").map(encodeURIComponent).join("/")}`;
}

function decodeBase64(value: string): Uint8Array {
  const decoded = atob(value);
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) {
    bytes[index] = decoded.charCodeAt(index);
  }
  return bytes;
}

async function sha256(value: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(value));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function responseError(response: Response): Promise<Error> {
  const body = await response.text().catch(() => "");
  return new Error(
    `Cloudflare Sandbox Bridge ${response.status}${body === "" ? "" : `: ${body}`}`,
  );
}

async function* parseSse(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<{ event: string; data: string }> {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  const parseLine = (line: string) => {
    if (line.startsWith("event:")) event = line.slice("event:".length).trimStart();
    if (line.startsWith("data:")) data.push(line.slice("data:".length).trimStart());
  };
  try {
    for (;;) {
      const next = await reader.read();
      if (signal?.aborted) throw signal.reason;
      buffer += next.done ? decoder.decode() : decoder.decode(next.value, { stream: true });
      while (true) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line === "") {
          if (data.length > 0) yield { event, data: data.join("\n") };
          event = "message";
          data = [];
        } else {
          parseLine(line);
        }
      }
      if (next.done) break;
    }
    if (buffer !== "") parseLine(buffer.replace(/\r$/, ""));
    if (data.length > 0) yield { event, data: data.join("\n") };
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function checkpointMetadata(checkpoint: SandboxCheckpointHandle): BridgeCheckpointMetadata {
  const metadata = checkpoint.metadata;
  const blobKey = metadata?.blobKey;
  const contentHash = metadata?.contentHash;
  const size = metadata?.size;
  if (
    checkpoint.provider !== providerName
    || checkpoint.kind !== "filesystem"
    || checkpoint.scope !== "portable"
    || typeof blobKey !== "string"
    || blobKey === ""
    || typeof contentHash !== "string"
    || !contentHash.startsWith("sha256:")
    || typeof size !== "number"
    || !Number.isSafeInteger(size)
    || size < 0
  ) {
    throw new Error("Incompatible Cloudflare Bridge workspace checkpoint");
  }
  return { blobKey, contentHash, size };
}

export class CloudflareBridgeRuntime implements FullHarnessSandboxPort {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #runtimeId: string;
  readonly #store: BlobStore;
  readonly #prefix: string;
  readonly #excludes: readonly string[];
  readonly #maxHydrateBytes: number;
  readonly #fetch: BridgeFetch;
  #workspaceRoot: string;
  #env: Record<string, string> = {};
  #destroyed = false;
  #destroyPromise: Promise<void> | null = null;

  constructor(input: CloudflareBridgeProviderOptions & { runtimeId: string; workspaceRoot?: string }) {
    this.#baseUrl = input.baseUrl.replace(/\/+$/g, "");
    this.#apiKey = input.apiKey;
    this.#runtimeId = input.runtimeId;
    this.#store = input.checkpointStore;
    this.#prefix = safePrefix(input.checkpointKeyPrefix);
    this.#excludes = [...new Set([...(input.checkpointExcludes ?? []), ".oma-egress"])];
    this.#maxHydrateBytes = input.maxHydrateBytes ?? defaultMaxHydrateBytes;
    this.#fetch = input.fetch ?? globalThis.fetch.bind(globalThis);
    this.#workspaceRoot = input.workspaceRoot === undefined
      ? DEFAULT_WORKSPACE_ROOT
      : workspaceRootFromProbe(input.workspaceRoot);
    if (this.#baseUrl === "" || this.#apiKey === "" || this.#runtimeId === "") {
      throw new Error("Cloudflare Bridge baseUrl, apiKey, and runtimeId are required");
    }
    if (!Number.isSafeInteger(this.#maxHydrateBytes) || this.#maxHydrateBytes <= 0) {
      throw new RangeError("Cloudflare Bridge maxHydrateBytes must be a positive integer");
    }
  }

  runtimeHandle() {
    return { provider: providerName, runtimeId: this.#runtimeId };
  }

  async resolveWorkspaceRoot(): Promise<string> {
    return this.#workspaceRoot;
  }

  /** Probe WORKDIR without an explicit cwd (ADR 0016). */
  async probeWorkspaceRoot(): Promise<string> {
    const result = await this.#execute(["pwd"], { cwd: null, timeoutMs: 30_000 });
    if (result.exitCode !== 0) {
      throw new Error(
        `Cloudflare Bridge could not resolve the working directory (exit ${result.exitCode}): ${new TextDecoder().decode(result.stderr)}`,
      );
    }
    const resolved = workspaceRootFromProbe(new TextDecoder().decode(result.stdout));
    this.#workspaceRoot = resolved;
    return resolved;
  }

  /** Probe WORKDIR and ensure workspace root, `/oma`, outputs, and memory dirs exist and are writable. */
  async prepareWorkspace(): Promise<string> {
    const workspaceRoot = await this.probeWorkspaceRoot();
    const dirs = [...new Set([workspaceRoot, PLATFORM_ROOT, "/mnt/session/outputs", "/mnt/memory"])];
    const prep = await this.#execute(["sh", "-c", ensureWritableDirsCommand(dirs)], {
      cwd: null,
      timeoutMs: 30_000,
    });
    if (prep.exitCode !== 0) {
      throw new Error(
        `Cloudflare Bridge could not prepare workspace directories (exit ${prep.exitCode}): ${new TextDecoder().decode(prep.stderr)}`,
      );
    }
    return workspaceRoot;
  }

  runtimeCapabilities() {
    return { lease: false, suspend: [], checkpoint: ["filesystem" as const] };
  }

  async #request(path: string, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${this.#apiKey}`);
    const response = await this.#fetch(
      `${this.#baseUrl}/v1/sandbox/${encodeURIComponent(this.#runtimeId)}${path}`,
      { ...init, headers },
    );
    return response;
  }

  // Native /running is read-only and never starts a stopped container. Keep
  // the shared explicit-destroy tombstone so other attachments also fail
  // closed after an operator-requested deletion.
  get #tombstoneKey(): string {
    return `${this.#prefix}/${encodeURIComponent(this.#runtimeId)}.destroyed`;
  }

  async status(): Promise<SandboxRuntimeStatus> {
    if (this.#destroyed) return "stopped";
    if (await this.#store.head(this.#tombstoneKey) !== null) {
      this.#destroyed = true;
      return "stopped";
    }
    const response = await this.#request("/running");
    if (!response.ok) throw await responseError(response);
    const body = await response.json() as { running?: unknown };
    return body.running === true ? "running" : "stopped";
  }

  async renewLease(): Promise<void> {
    if (await this.status() !== "running") {
      throw new Error("Cloudflare Bridge sandbox is not running");
    }
  }

  /** One bounded GET, no provider attach/renew/start and no fallback. A legacy
   * bridge without this route is explicitly unavailable, not a stopped runner. */
  async observeWorkProcess(scope: WorkProcessScope): Promise<WorkProcessObservation> {
    if (!validWorkProcessScope(scope)) throw new Error("Invalid Work process observation scope");
    // Snapshot only scope fields before any await; callers cannot rebind a
    // pending request by mutating their object (or smuggle extra fields out).
    const expected: WorkProcessScope = { workspaceId: scope.workspaceId, environmentId: scope.environmentId,
      sessionId: scope.sessionId, workId: scope.workId, generation: scope.generation, holder: scope.holder };
    const query = new URLSearchParams(workProcessScopeKeys.map(k => [k, String(expected[k])]));
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      return await Promise.race([
        (async () => {
          const response = await this.#request(`/work-process?${query}`, { method: "GET", redirect: "error", signal: controller.signal, cache: "no-store" });
          if (!response.ok || response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
            void response.body?.cancel().catch(() => undefined);
            throw new Error("Work process observation unavailable");
          }
          const body = response.body?.getReader();
          if (!body) throw new Error("Work process observation body missing");
          if (controller.signal.aborted) { void body.cancel().catch(() => undefined); throw new Error("Observation timed out"); }
          reader = body;
          const chunks: Uint8Array[] = [];
          let size = 0;
          for (;;) {
            const chunk = await body.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > 16384) throw new Error("Work process observation too large");
            chunks.push(chunk.value);
          }
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
          return parseWorkProcessObservation(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)), this.#runtimeId, expected);
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error("Observation timed out")); }, 5000);
        }),
      ]);
    } catch {
      // Never echo remote errors, headers, URLs or capability data.
      throw new Error("Work process observation unavailable or mismatched");
    } finally {
      clearTimeout(timer);
      controller.abort();
      // A remote cancel can hang too; disposal must not defeat the deadline.
      if (reader) void reader.cancel().catch(() => undefined);
    }
  }

  async suspend(): Promise<SandboxCheckpointHandle> {
    throw new Error("Cloudflare Sandbox Bridge does not expose runtime suspension");
  }

  async resume(checkpoint: SandboxCheckpointHandle): Promise<void> {
    await this.#hydrate(checkpointMetadata(checkpoint));
  }

  async checkpoint(input: { kind: "filesystem" | "memory"; name?: string }) {
    if (input.kind !== "filesystem") {
      throw new Error("Cloudflare Sandbox Bridge only supports filesystem checkpoints");
    }
    const excludes = this.#excludes.length === 0
      ? ""
      : `?excludes=${encodeURIComponent(this.#excludes.join(","))}`;
    const response = await this.#request(`/persist${excludes}`, { method: "POST" });
    if (!response.ok) throw await responseError(response);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > this.#maxHydrateBytes) {
      throw new Error(
        `Cloudflare Bridge workspace archive exceeds hydrate limit (${this.#maxHydrateBytes})`,
      );
    }
    const hash = await sha256(bytes);
    const name = (input.name ?? hash).replace(/[^A-Za-z0-9._-]/g, "-");
    const blobKey = `${this.#prefix}/${encodeURIComponent(this.#runtimeId)}/${name}-${hash}.tar`;
    const stored = await this.#store.put(blobKey, bytes, {
      httpMetadata: { contentType: "application/x-tar" },
      customMetadata: { sha256: hash, runtimeId: this.#runtimeId },
      precondition: { type: "ifNoneMatch", value: "*" },
    });
    if (stored === null) {
      const existing = await this.#store.get(blobKey);
      if (
        existing === null
        || existing.size !== bytes.byteLength
        || await sha256(await existing.bytes()) !== hash
      ) {
        throw new Error("Cloudflare Bridge checkpoint storage collision");
      }
    }
    return {
      provider: providerName,
      checkpointId: `sha256:${hash}`,
      sourceRuntimeId: this.#runtimeId,
      kind: "filesystem" as const,
      scope: "portable" as const,
      metadata: {
        blobKey,
        contentHash: `sha256:${hash}`,
        size: bytes.byteLength,
      },
    } satisfies SandboxCheckpointHandle;
  }

  async #hydrate(metadata: BridgeCheckpointMetadata): Promise<void> {
    if (metadata.size > this.#maxHydrateBytes) {
      throw new Error("Cloudflare Bridge checkpoint exceeds hydrate limit");
    }
    const object = await this.#store.get(metadata.blobKey);
    if (object === null || object.size !== metadata.size) {
      throw new Error("Cloudflare Bridge checkpoint archive is missing or has the wrong size");
    }
    const bytes = await object.bytes();
    if (`sha256:${await sha256(bytes)}` !== metadata.contentHash) {
      throw new Error("Cloudflare Bridge checkpoint archive hash mismatch");
    }
    const response = await this.#request("/hydrate", {
      method: "POST",
      headers: { "content-type": "application/x-tar" },
      body: bytes,
    });
    if (!response.ok) throw await responseError(response);
  }

  async spawnDuplexProcess(spec: SandboxDuplexProcessSpec): Promise<SandboxDuplexProcess> {
    const stdout = new TransformStream<Uint8Array, Uint8Array>();
    const stderr = new TransformStream<Uint8Array, Uint8Array>();
    const stdoutWriter = stdout.writable.getWriter();
    const stderrWriter = stderr.writable.getWriter();
    const mergedEnv: Record<string, string> = { ...this.#env };
    for (const [key, value] of Object.entries(spec.env ?? {})) {
      if (value === undefined) delete mergedEnv[key];
      else mergedEnv[key] = value;
    }
    const env = Object.entries(mergedEnv).sort(([left], [right]) => left.localeCompare(right));
    const cwd = safeWorkspaceDirectory(spec.cwd, this.#workspaceRoot);
    // Env values (which can include registered secrets) must never be put in
    // argv: the Bridge joins argv into the container command line. Instead
    // they go in the body of a per-process Bridge session (`POST /session`,
    // applied to the session shell's process env), and the exec runs in it.
    const sessionId = env.length === 0 ? null : `oma-spawn-${randomHex(16)}`;
    const deleteSession = async () => {
      if (sessionId === null) return;
      await this.#request(`/session/${encodeURIComponent(sessionId)}`, { method: "DELETE" })
        .then((r) => { void r.body?.cancel().catch(() => undefined); })
        .catch(() => undefined);
    };
    if (sessionId !== null) {
      const created = await this.#request("/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: sessionId, cwd, env: Object.fromEntries(env) }),
      });
      if (!created.ok) {
        const error = await responseError(created);
        await deleteSession();
        throw error;
      }
      void created.body?.cancel().catch(() => undefined);
    }
    let response: Response;
    try {
      response = await this.#request("/process", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(sessionId === null ? {} : { "session-id": sessionId }),
        },
        body: JSON.stringify({ argv: [spec.command, ...(spec.args ?? [])], cwd }),
      });
    } catch (error) {
      await deleteSession();
      throw error;
    }
    if (!response.ok) { await deleteSession(); throw await responseError(response); }
    const createdProcess = await response.json() as { id?: unknown };
    if (typeof createdProcess.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(createdProcess.id)) {
      await deleteSession(); throw new Error("Cloudflare Bridge returned an invalid process id");
    }
    const processPath = "/process/" + encodeURIComponent(createdProcess.id);
    const requestProcess = async (path: string, init?: RequestInit) => {
      const result = await this.#request(processPath + path, init);
      if (!result.ok) throw await responseError(result);
      return result;
    };
    // Bound cleanup independently of response disposal and of transports that
    // ignore AbortSignal. The identity is durable before a remote kill can hang.
    const cleanupStep = async <T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          Promise.resolve().then(() => run(controller.signal)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error("Cloudflare Bridge process cleanup timed out"));
            }, 5_000);
          }),
        ]);
      } finally { clearTimeout(timer); }
    };
    const cleanupFailedStart = async (failure: unknown): Promise<never> => {
      const identity = { provider: providerName, runtimeId: this.#runtimeId, processId: createdProcess.id, state: "cleanup_unconfirmed" };
      const key = this.#prefix + "/processes/" + encodeURIComponent(this.#runtimeId) + "/" + encodeURIComponent(String(createdProcess.id)) + ".json";
      let recorded = false;
      let storageFailure: unknown;
      try {
        recorded = await cleanupStep(async () => await this.#store.put(key, JSON.stringify(identity), { precondition: { type: "ifNoneMatch", value: "*" } }) !== null);
        if (!recorded) storageFailure = new Error("Process cleanup identity was not stored");
      } catch (error) { storageFailure = error; }
      let cleanupFailure: unknown;
      try {
        await cleanupStep(async signal => {
          const killed = await requestProcess("/signal", { method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ signal: "SIGKILL" }) });
          const result = await killed.json() as { exit_code?: unknown };
          if (!Number.isSafeInteger(result.exit_code)) throw new Error("Process exit was not confirmed");
        });
      } catch (error) { cleanupFailure = error; }
      if (cleanupFailure === undefined && !recorded) {
        // A timed-out PUT is not cancelled: it may still create its identity.
        // Keep a terminal tombstone at the same key. The initial create-only
        // PUT cannot overwrite it, whether it writes before or after this PUT.
        // BlobStore's conditional-write contract is required here; failure is
        // exposed with identity, never treated as durable cancellation.
        try {
          const terminal = await cleanupStep(async () => this.#store.put(key, JSON.stringify({ ...identity, state: "cleanup_confirmed" })));
          if (terminal === null) throw new Error("Process cleanup confirmation was not stored");
        } catch (error) { storageFailure = error; }
      }
      if (cleanupFailure === undefined && recorded) {
        // A failed delete leaves a conservative, recoverable identity, not a
        // lost process. Never remove the identity before real exit confirmation.
        try { await cleanupStep(async () => this.#store.delete(key)); }
        catch (error) { storageFailure = error; }
      }
      await cleanupStep(async () => deleteSession()).catch(() => undefined);
      if (cleanupFailure !== undefined || storageFailure !== undefined) {
        throw Object.assign(new Error("Cloudflare Bridge process cleanup unconfirmed"), { ...identity, recorded, cleanupConfirmed: cleanupFailure === undefined, cause: failure, cleanupFailure, storageFailure });
      }
      throw failure;
    };
    try { response = await this.#request(processPath + "/events"); }
    catch (error) { return cleanupFailedStart(error); }
    if (!response.ok) {
      // Error text is untrusted streaming I/O, not a prerequisite for killing
      // the already allocated process. Dispose independently of cleanup.
      void response.body?.cancel().catch(() => undefined);
      return cleanupFailedStart(new Error(`Cloudflare Bridge process events failed (HTTP ${response.status})`));
    }
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      void response.body?.cancel().catch(() => undefined);
      return cleanupFailedStart(new Error("Cloudflare Bridge process did not return an SSE stream"));
    }
    const terminalRead = new AbortController();
    let outputFailure: Error | undefined;
    let terminalTimer: ReturnType<typeof setTimeout> | undefined;
    const exited = (async () => {
      try {
        for await (const message of parseSse(response.body!, terminalRead.signal)) {
          if (message.event === "stdout") {
            await stdoutWriter.write(decodeBase64(message.data));
          } else if (message.event === "stderr") {
            await stderrWriter.write(decodeBase64(message.data));
          } else if (message.event === "exit") {
            const payload = JSON.parse(message.data) as { exit_code?: unknown };
            if (!Number.isSafeInteger(payload.exit_code)) {
              throw new Error("Cloudflare Bridge exec returned an invalid exit event");
            }
            return { code: Number(payload.exit_code), signal: null };
          } else if (message.event === "error") {
            const payload = JSON.parse(message.data) as { error?: unknown; code?: unknown };
            const error = Object.assign(new Error(
              `Cloudflare Bridge exec error${
                typeof payload.code === "string" ? ` (${payload.code})` : ""
              }: ${String(payload.error ?? "unknown")}`,
            ), { code: payload.code });
            if (payload.code !== "OUTPUT_INCOMPLETE" || outputFailure) throw error;
            // Output loss is not process loss. Preserve the stream failure while
            // reading the immediately following real exit, never a signal ACK.
            outputFailure = error;
            void stdoutWriter.abort(error).catch(() => undefined);
            void stderrWriter.abort(error).catch(() => undefined);
            terminalTimer = setTimeout(() => terminalRead.abort(error), 1_000);
          }
        }
        throw outputFailure ?? new Error("Cloudflare Bridge process stream ended without a terminal event");
      } finally {
        clearTimeout(terminalTimer);
        await Promise.allSettled([
          stdoutWriter.close(),
          stderrWriter.close(),
          deleteSession(),
        ]);
      }
    })();
    return {
      stdin: new WritableStream<Uint8Array>({
        async write(bytes) {
          await requestProcess("/stdin", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: bytes });
        },
        async close() { await requestProcess("/stdin", { method: "DELETE" }); },
        async abort() { await requestProcess("/stdin", { method: "DELETE" }); },
      }),
      stdout: stdout.readable,
      stderr: stderr.readable,
      async kill(signal = "SIGTERM") {
        const response = await requestProcess("/signal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signal }) });
        const result = await response.json() as { exit_code?: unknown };
        if (!Number.isSafeInteger(result.exit_code)) throw new Error("Cloudflare Bridge signal did not confirm a real process exit");
      },
      exited,
    };
  }

  async startManagedProcess(spec: SandboxManagedProcessSpec): Promise<SandboxManagedProcessHandle> {
    return startManagedProcessViaDuplex(this, spec, { idPrefix: providerName, defaultCwd: this.#workspaceRoot });
  }

  async setEnvVars(envVars: Record<string, string>): Promise<void> {
    this.#env = { ...this.#env, ...envVars };
  }

  async execRaw(
    command: string,
    opts: { stdin?: string; timeoutMs?: number } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const envArgs = Object.entries(this.#env).map(([k, v]) => `${k}=${v}`);
    const baseCommand = opts.stdin === undefined
      ? command
      : `printf '%s' '${Buffer.from(opts.stdin, "utf8").toString("base64")}' | base64 -d | sh -c '${command.replaceAll("'", "'\\''")}'`;
    const argv = envArgs.length === 0
      ? ["sh", "-lc", baseCommand]
      : ["env", ...envArgs, "sh", "-lc", baseCommand];
    const result = await this.#execute(argv, {
      cwd: this.#workspaceRoot,
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    });
    return {
      exitCode: result.exitCode,
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
    };
  }

  async #execute(
    argv: readonly string[],
    input: { cwd: string | null; timeoutMs?: number },
  ): Promise<{ stdout: Uint8Array; stderr: Uint8Array; exitCode: number }> {
    const cwd = input.cwd === null ? undefined : safeWorkspaceDirectory(input.cwd, this.#workspaceRoot);
    try {
      const response = await this.#request("/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          argv,
          ...(input.timeoutMs === undefined ? {} : { timeout_ms: input.timeoutMs }),
          ...(cwd === undefined ? {} : { cwd }),
        }),
      });
      if (!response.ok || response.body === null) throw await responseError(response);
      if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        throw new Error("Cloudflare Bridge exec did not return an SSE stream");
      }
      const output: Uint8Array[] = [];
      const errors: Uint8Array[] = [];
      let exitCode: number | null = null;
      for await (const message of parseSse(response.body)) {
        if (message.event === "stdout") output.push(decodeBase64(message.data));
        if (message.event === "stderr") errors.push(decodeBase64(message.data));
        if (message.event === "exit") {
          const payload = JSON.parse(message.data) as { exit_code?: unknown };
          if (!Number.isSafeInteger(payload.exit_code)) {
            throw new Error("Cloudflare Bridge exec returned an invalid exit event");
          }
          exitCode = Number(payload.exit_code);
        }
        if (message.event === "error") {
          const payload = JSON.parse(message.data) as { error?: unknown; code?: unknown };
          throw new Error(
            `Cloudflare Bridge exec failed${
              typeof payload.code === "string" ? ` (${payload.code})` : ""
            }: ${String(payload.error ?? "unknown")}`,
          );
        }
      }
      if (exitCode === null) throw new Error("Cloudflare Bridge exec stream ended without an exit event");
      return { stdout: joinBytes(output), stderr: joinBytes(errors), exitCode };
    } catch (cause) {
      throw Object.assign(new Error(cause instanceof Error ? cause.message : String(cause), { cause }), { outcome: "dispatched_unknown" });
    }
  }

  async exec(command: string, timeout = 10_000): Promise<string> {
    const result = await this.#execute(["sh", "-lc", command], {
      cwd: this.#workspaceRoot,
      timeoutMs: timeout,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `Cloudflare Bridge command exited with ${result.exitCode}: ${new TextDecoder().decode(result.stderr)}`,
      );
    }
    return new TextDecoder().decode(result.stdout);
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    const platformRoute = platformStateRoute(path);
    if (platformRoute !== null) {
      const response = await this.#request(platformRoute);
      if (!response.ok) throw await responseError(response);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxPlatformStateBytes) throw new Error("Cloudflare Bridge platform state exceeds 1 MiB");
      return bytes;
    }
    if (path.startsWith("/mnt/")) {
      const result = await this.#execute(
        ["base64", "-w", "0", safeOutputPath(path)],
        { cwd: this.#workspaceRoot },
      );
      if (result.exitCode !== 0) {
        throw new Error(
          `Cloudflare Bridge output read exited with ${result.exitCode}: ${new TextDecoder().decode(result.stderr)}`,
        );
      }
      return decodeBase64(new TextDecoder().decode(result.stdout).replace(/\s+/g, ""));
    }
    const response = await this.#request(`/file/${encodeWorkspacePath(path, this.#workspaceRoot)}`);
    if (!response.ok) throw await responseError(response);
    return new Uint8Array(await response.arrayBuffer());
  }

  async readFile(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFileBytes(path));
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    const platformRoute = platformStateRoute(path);
    if (platformRoute !== null) {
      if (bytes.byteLength > maxPlatformStateBytes) throw new Error("Cloudflare Bridge platform state exceeds 1 MiB");
      const response = await this.#request(platformRoute, {
        method: "PUT", headers: { "content-type": "application/octet-stream" }, body: bytes,
      });
      if (!response.ok) throw await responseError(response);
      return path;
    }
    if (path.startsWith("/mnt/")) {
      safeOutputPath(path);
      // The official file route is workspace-only. Keep the same narrow
      // Session-output exception as reads, with data/path as argv operands.
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      const result = await this.#execute([
        "sh", "-c", 'mkdir -p -- "$(dirname -- "$2")" && printf %s "$1" | base64 -d > "$2"',
        "oma-output-write", btoa(binary), path,
      ], { cwd: this.#workspaceRoot });
      if (result.exitCode !== 0) {
        throw new Error(
          `Cloudflare Bridge output write exited with ${result.exitCode}: ${new TextDecoder().decode(result.stderr)}`,
        );
      }
      return path;
    }
    const response = await this.#request(`/file/${encodeWorkspacePath(path, this.#workspaceRoot)}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
    });
    if (!response.ok) throw await responseError(response);
    return path.startsWith("/") ? path : `${this.#workspaceRoot}/${path}`;
  }

  async writeFile(path: string, content: string): Promise<string> {
    return this.writeFileBytes(path, new TextEncoder().encode(content));
  }

  async destroy(): Promise<void> {
    if (this.#destroyed) return;
    if (this.#destroyPromise !== null) return this.#destroyPromise;
    const operation = (async () => {
      // Written before the DELETE so a failed write leaves the sandbox
      // untouched, and a failed DELETE fails closed (reported as stopped).
      await this.#store.put(this.#tombstoneKey, "destroyed");
      const response = await this.#request("", { method: "DELETE" });
      if (!response.ok && response.status !== 404) throw await responseError(response);
      this.#destroyed = true;
    })();
    this.#destroyPromise = operation;
    try {
      await operation;
    } finally {
      if (!this.#destroyed) this.#destroyPromise = null;
    }
  }
}

function joinBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function createCloudflareBridgeProvider(
  options: CloudflareBridgeProviderOptions,
): SandboxProviderPort<CloudflareBridgeRuntime> {
  const baseUrl = options.baseUrl.replace(/\/+$/g, "");
  const fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const requestRoot = async (init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${options.apiKey}`);
    return fetch(`${baseUrl}/v1/sandbox`, { ...init, headers });
  };
  const attach = (runtimeId: string) => new CloudflareBridgeRuntime({
    ...options,
    baseUrl,
    fetch,
    runtimeId,
  });
  const create = async (
    _context?: unknown,
    _env?: unknown,
    acquisition?: { signal?: AbortSignal },
  ) => {
    acquisition?.signal?.throwIfAborted();
    const response = await requestRoot({ method: "POST" });
    if (!response.ok) throw await responseError(response);
    const body = await response.json() as { id?: unknown };
    if (typeof body.id !== "string" || body.id === "") {
      throw new Error("Cloudflare Sandbox Bridge returned an invalid sandbox id");
    }
    const runtime = attach(body.id);
    try {
      const recorded = await options.checkpointStore.put(
        safePrefix(options.checkpointKeyPrefix) + "/allocations/" + encodeURIComponent(body.id) + ".json",
        JSON.stringify(runtime.runtimeHandle()),
      );
      if (!recorded) throw new Error("Cloudflare Bridge allocation handle was not persisted");
      const claimed = await fetch(baseUrl + "/v1/sandbox/" + encodeURIComponent(body.id) + "/claim", {
        method: "POST", headers: { authorization: "Bearer " + options.apiKey },
      });
      // The official Cloudflare Sandbox Bridge API owns an allocation at
      // create time and does not expose the newer OpenMA `/claim` extension.
      // Keep the extension when a deployment implements it, but accept a
      // deliberate 404 so the provider can talk to the official API. Any
      // other response is still a real allocation failure.
      if (!claimed.ok && claimed.status !== 404) throw await responseError(claimed);
      acquisition?.signal?.throwIfAborted();
      await runtime.prepareWorkspace();
      return runtime;
    } catch (error) {
      await runtime.destroy().catch(() => undefined);
      throw error;
    }
  };
  return {
    create,
    async resume(handle) {
      if (handle.provider !== providerName || handle.runtimeId === "") {
        throw new Error("Incompatible Cloudflare Bridge runtime handle");
      }
      return attach(handle.runtimeId);
    },
    async restore(checkpoint) {
      checkpointMetadata(checkpoint);
      const runtime = await create();
      try {
        await runtime.resume(checkpoint);
        return runtime;
      } catch (error) {
        await Promise.allSettled([runtime.destroy()]);
        throw error;
      }
    },
  };
}

export function createCloudflareBridgeManagedRuntime(
  options: CloudflareBridgeManagedRuntimeOptions,
) {
  const bridgeProvider = createCloudflareBridgeProvider(options);
  const provider: ProviderManagedRuntimeProviderPort<CloudflareBridgeRuntime> = {
    create: (context, environment, acquisition) => {
      if (acquisition === undefined) {
        throw new Error("Cloudflare Bridge managed allocation requires acquisition context");
      }
      requireRuntimeEnvironmentArtifact(
        acquisition.environment,
        providerName,
        ["preinstalled", "bootstrap"],
      );
      return bridgeProvider.create(context, environment);
    },
    resume: (handle, context, environment) =>
      bridgeProvider.resume(handle, context, environment),
    restore: (checkpoint, context, environment, acquisition) => {
      if (acquisition === undefined) {
        throw new Error("Cloudflare Bridge managed restore requires acquisition context");
      }
      requireRuntimeEnvironmentArtifact(
        acquisition.environment,
        providerName,
        ["preinstalled", "bootstrap"],
      );
      return bridgeProvider.restore(checkpoint, context, environment);
    },
  };
  return createProviderManagedRuntime({
    providerName,
    provider,
    context: (scope): SandboxFactoryContext => ({
      sessionId: scope.sessionId,
      workdir: "/workspace",
    }),
    environment: (): SandboxFactoryEnv => ({}),
    runtimeEnvironment: options.runtimeEnvironment
      ?? createPreinstalledRuntimeEnvironment({
        type: "base",
        identity: "cloudflare-bridge:preinstalled",
      }),
    leaseTtlMs: options.leaseTtlMs,
    ...(options.readiness === undefined ? {} : { readiness: options.readiness }),
    sandboxCapabilities: {
      suspendResume: "unsupported",
      hardTerminate: "supported",
      runtimeCheckpoints: [],
    },
    workspace: {
      strategies: ["checkpoint_restore"],
      portableCheckpointKind: "filesystem",
    },
    ...(options.outputStore === undefined || options.outputStore === null
      ? {}
      : {
          outputs: {
            store: options.outputStore,
            keyPrefix: options.outputKeyPrefix ?? "cloudflare-bridge-output-candidates",
            durability: "durable" as const,
          },
        }),
    drivers: ["ama_worker"],
  });
}

/** Provider-driver projection for an operator-deployed official Sandbox
 * Bridge. The Bridge credential and HTTP client never cross this Port. */
export function createCloudflareBridgeManagedRuntimeDriver(
  options: CloudflareBridgeManagedRuntimeOptions,
): ManagedRuntimeProviderDriverPort {
  const hasOutputStore = options.outputStore !== undefined && options.outputStore !== null;
  return {
    descriptor() {
      return {
        provider: "cloudflare-bridge",
        version: "1.0.0",
        placements: ["driver_service"],
        capabilities: {
          sandbox: {
            suspendResume: "unsupported",
            hardTerminate: "supported",
            runtimeCheckpoints: [],
          },
          workspace: { strategies: ["checkpoint_restore"] },
          outputs: {
            strategies: hasOutputStore
              ? [{ strategy: "final_collect", durability: "durable" }]
              : [],
          },
          harness: { drivers: ["ama_worker"] },
        },
        credentialEgress: {
          enforcement: "unsupported",
          credentialMode: "snapshot",
          interceptedProtocols: [],
        },
      };
    },
    async create(input) {
      if (input.placement !== "driver_service") {
        throw new Error(
          `Cloudflare Sandbox Bridge does not support ${input.placement} placement`,
        );
      }
      const runtime = createCloudflareBridgeManagedRuntime(options);
      return {
        sandbox: runtime.sandbox,
        workspace: runtime.workspace,
        outputs: runtime.outputs,
        harnessDriver: runtime.harness,
        ...(options.sessionInputs === undefined
          ? {}
          : { sessionInputs: options.sessionInputs }),
      };
    },
  };
}
