import type {
  FullHarnessSandboxPort,
  ProcessHandle,
  SandboxCheckpointHandle,
  SandboxCheckpointKind,
  SandboxDuplexProcess,
  SandboxDuplexProcessSpec,
  SandboxManagedProcessHandle,
  SandboxManagedProcessSpec,
  SandboxRuntimeStatus,
  SandboxSessionOutputMountPort,
} from "@open-managed-agents/sandbox";
import { PLATFORM_ROOT, SandboxGoneError, workspaceRootFromProbe } from "@open-managed-agents/sandbox";
import { startManagedProcessViaDuplex } from "@open-managed-agents/sandbox-port-kit";
import type { Sandbox, SandboxPlease } from "sandboxplease";
import { quote, spawnDuplex, startBackground, type ProcessExecutor } from "./process";

export const SANDBOXPLEASE_PROVIDER = "sandboxplease";
const OUTPUTS = "/mnt/session/outputs";
/** Longest single exec the SandboxPlease API runs. */
const MAX_EXEC_SECONDS = 600;
const SDK_PACKAGE = ["sandbox", "please"].join("");

export interface SandboxPleaseConnection {
  apiKey: string;
  /** `"auto"`, a provider (`"e2b"`) or a provider and size (`"e2b/large"`). */
  sandbox: string;
  size: string;
  baseURL?: string;
}

export function optionsFromEnvironment(env: Readonly<Record<string, string | undefined>>): SandboxPleaseConnection {
  const apiKey = env.SANDBOXPLEASE_API_KEY?.trim();
  if (!apiKey) throw new Error("SandboxPlease requires SANDBOXPLEASE_API_KEY");
  const baseURL = env.SANDBOXPLEASE_BASE_URL?.trim();
  return {
    apiKey,
    sandbox: env.SANDBOXPLEASE_SANDBOX?.trim() || "auto",
    size: env.SANDBOXPLEASE_SIZE?.trim() || "small",
    ...(baseURL ? { baseURL } : {}),
  };
}

export async function createSandboxPleaseClient(connection: SandboxPleaseConnection): Promise<SandboxPlease> {
  const { SandboxPlease } = await (import(/* @vite-ignore */ SDK_PACKAGE) as Promise<typeof import("sandboxplease")>).catch(() => {
    throw new Error("SandboxPlease requires the optional sandboxplease SDK");
  });
  return new SandboxPlease({
    apiKey: connection.apiKey,
    ...(connection.baseURL ? { baseURL: connection.baseURL } : {}),
  });
}

export function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code : undefined;
}

export function isGone(error: unknown): boolean {
  return errorCode(error) === "sandbox_ended" || errorCode(error) === "not_found";
}

async function call<T>(operation: string, run: () => Promise<T>, { sandbox = false, file = false } = {}): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (sandbox && isGone(error) && (!file || errorCode(error) === "sandbox_ended")) {
      throw new SandboxGoneError("SandboxPlease sandbox no longer exists");
    }
    if (file && isGone(error)) throw new Error("No such file in the SandboxPlease sandbox");
    throw new Error(`SandboxPlease ${operation} failed (${errorCode(error) ?? "unknown error"})`, { cause: error });
  }
}

export class SandboxPleaseSandbox implements FullHarnessSandboxPort, SandboxSessionOutputMountPort {
  private env: Record<string, string> = {};
  private secrets: Array<{ prefix: string; values: Record<string, string> }> = [];
  private readonly processes: ProcessExecutor;

  constructor(
    private readonly client: SandboxPlease,
    private readonly sandbox: Sandbox,
    private readonly workspaceRoot: string,
  ) {
    this.processes = {
      run: (cmd, options) => call("exec", () => this.sandbox.exec(cmd, {
        cwd: options.cwd ?? this.workspaceRoot,
        timeout: options.timeoutSeconds,
        ...(options.env ? { env: options.env } : {}),
        ...(options.onStdout ? { onStdout: options.onStdout } : {}),
        ...(options.onStderr ? { onStderr: options.onStderr } : {}),
      }), { sandbox: true }),
      isGone: async () => (await this.status()) === "stopped",
    };
  }

  get id(): string { return this.sandbox.id; }
  get provider(): string { return this.sandbox.provider; }
  get pricePerHour(): number { return this.sandbox.pricePerHour; }

  async resolveWorkspaceRoot(): Promise<string> { return this.workspaceRoot; }

  async setEnvVars(env: Record<string, string>): Promise<void> {
    Object.assign(this.env, env);
  }

  registerCommandSecrets(prefix: string, values: Record<string, string>): void {
    this.secrets.push({ prefix, values });
  }

  commandEnv(command: string): Record<string, string> {
    const env = { ...this.env };
    for (const { prefix, values } of this.secrets) {
      if (command.startsWith(prefix)) Object.assign(env, values);
    }
    return env;
  }

  async execRaw(command: string, options: { timeoutMs?: number; env?: Record<string, string> } = {}) {
    return this.processes.run(command, {
      env: options.env ?? this.commandEnv(command),
      timeoutSeconds: Math.min(MAX_EXEC_SECONDS, Math.max(1, Math.ceil((options.timeoutMs ?? 120_000) / 1000))),
    });
  }

  async exec(command: string, timeout = 120_000): Promise<string> {
    const { stdout, stderr, exitCode } = await this.execRaw(command, { timeoutMs: timeout });
    const separator = stdout && !stdout.endsWith("\n") ? "\n" : "";
    return (stdout + (stderr ? separator + stderr : "")).trimEnd()
      + (exitCode === 0 ? "" : `\n[exit ${exitCode}]`);
  }

  async startProcess(command: string): Promise<ProcessHandle> {
    return startBackground(this.processes, command, { cwd: this.workspaceRoot, env: this.commandEnv(command) });
  }

  async spawnDuplexProcess(spec: SandboxDuplexProcessSpec): Promise<SandboxDuplexProcess> {
    return spawnDuplex(this.processes, spec, { cwd: this.workspaceRoot, env: this.commandEnv(spec.command) });
  }

  async startManagedProcess(spec: SandboxManagedProcessSpec): Promise<SandboxManagedProcessHandle> {
    return startManagedProcessViaDuplex(this, spec, { idPrefix: "sandboxplease", defaultCwd: this.workspaceRoot });
  }

  private path(path: string): string {
    return path.startsWith("/") ? path : `${this.workspaceRoot}/${path}`;
  }

  async readFile(path: string): Promise<string> {
    return call("read file", () => this.sandbox.files.read(this.path(path)), { sandbox: true, file: true });
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    return call("read file", () => this.sandbox.files.readBytes(this.path(path)), { sandbox: true, file: true });
  }

  async writeFile(path: string, content: string): Promise<string> {
    await call("write file", () => this.sandbox.files.write(this.path(path), content), { sandbox: true, file: true });
    return `Wrote ${path}`;
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    await call("write file", () => this.sandbox.files.write(this.path(path), bytes), { sandbox: true, file: true });
    return `Wrote ${path}`;
  }

  sessionOutputMountCapabilities(): { durability: "best_effort" } {
    return { durability: "best_effort" };
  }

  async mountSessionOutputs(): Promise<void> {
    await call("prepare session outputs", () => this.sandbox.exec(writableDirectory(OUTPUTS), {
      check: true, timeout: 30,
    }), { sandbox: true });
  }

  runtimeHandle() { return { provider: SANDBOXPLEASE_PROVIDER, runtimeId: this.id }; }

  runtimeCapabilities() {
    return { lease: false, suspend: [], checkpoint: [] };
  }

  async status(): Promise<SandboxRuntimeStatus> {
    const sandbox = await call("status", () => this.client.sandboxes.get(this.id), { sandbox: true })
      .catch((error: unknown) => {
        if (error instanceof SandboxGoneError) return undefined;
        throw error;
      });
    if (!sandbox || sandbox.status === "killed") return "stopped";
    return sandbox.status === "paused" ? "suspended" : "running";
  }

  async renewLease(): Promise<never> {
    throw new Error("SandboxPlease has no lease renewal: any call resets its idle timeout");
  }

  async suspend(_input: { kind: SandboxCheckpointKind }): Promise<never> {
    throw new Error("SandboxPlease pauses through the Sandbox SDK v2 lifecycle");
  }

  async resume(_checkpoint: SandboxCheckpointHandle): Promise<never> {
    throw new Error("SandboxPlease resumes through the Sandbox SDK v2 lifecycle");
  }

  async checkpoint(_input: { kind: SandboxCheckpointKind }): Promise<never> {
    throw new Error("SandboxPlease snapshots through the Sandbox SDK v2 lifecycle");
  }

  async destroy(): Promise<void> {
    await call("destroy", () => this.sandbox.kill(), { sandbox: true }).catch((error: unknown) => {
      if (!(error instanceof SandboxGoneError)) throw error;
    });
  }
}

function writableDirectory(path: string): string {
  const directory = quote(path);
  return `(mkdir -p ${directory} && test -w ${directory}) || (sudo -n mkdir -p ${directory} && sudo -n chown "$(id -u):$(id -g)" ${directory})`;
}

/** Resolves the workspace root and makes the platform directories writable. */
export async function prepareSandboxPleaseRuntime(
  client: SandboxPlease,
  sandbox: Sandbox,
  setup?: string,
): Promise<SandboxPleaseSandbox> {
  const workspaceRoot = workspaceRootFromProbe((await call("probe workspace", () =>
    sandbox.exec("pwd", { check: true, timeout: 30 }), { sandbox: true })).stdout);
  const directories = [workspaceRoot, PLATFORM_ROOT, OUTPUTS, "/mnt/memory"].map(writableDirectory).join(" && ");
  await call("prepare workspace", () => sandbox.exec(
    [directories, setup].filter(Boolean).join("\n"),
    { check: true, timeout: 120 },
  ), { sandbox: true });
  return new SandboxPleaseSandbox(client, sandbox, workspaceRoot);
}
