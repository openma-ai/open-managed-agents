import type {
  SandboxCheckpointHandle,
  SandboxCheckpointKind,
  SandboxFactory,
  SandboxFactoryContext,
  SandboxFactoryEnv,
  SandboxPort,
  SandboxProviderPort,
  SandboxRuntimePort,
  SandboxRuntimeStatus,
  SandboxSessionOutputMountPort,
} from "@open-managed-agents/sandbox";
import { PLATFORM_ROOT, SandboxGoneError, workspaceRootFromProbe } from "@open-managed-agents/sandbox";
import type { Sandbox, SandboxPlease } from "sandboxplease";

const PROVIDER = "sandboxplease";
const OUTPUTS = "/mnt/session/outputs";

async function clientFor(env: SandboxFactoryEnv): Promise<SandboxPlease> {
  const apiKey = env.SANDBOXPLEASE_API_KEY?.trim();
  if (!apiKey) throw new Error("SandboxPlease requires SANDBOXPLEASE_API_KEY");
  const { SandboxPlease } = await import("sandboxplease").catch(() => {
    throw new Error("SandboxPlease requires the optional sandboxplease SDK");
  });
  return new SandboxPlease({ apiKey });
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code : undefined;
}

function isGone(error: unknown): boolean {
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
    throw new Error(`SandboxPlease ${operation} failed (${errorCode(error) ?? "unknown error"})`);
  }
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export class SandboxPleaseSandbox implements SandboxPort, SandboxRuntimePort, SandboxSessionOutputMountPort {
  private env: Record<string, string> = {};
  private secrets: Array<{ prefix: string; values: Record<string, string> }> = [];

  constructor(
    private readonly client: SandboxPlease,
    private readonly sandbox: Sandbox,
    private readonly workspaceRoot: string,
  ) {}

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

  async exec(command: string, timeout = 120_000): Promise<string> {
    const env = { ...this.env };
    for (const { prefix, values } of this.secrets) {
      if (command.startsWith(prefix)) Object.assign(env, values);
    }
    const { stdout, stderr, exitCode } = await call("exec", () => this.sandbox.exec(command, {
      cwd: this.workspaceRoot,
      timeout: Math.min(600, Math.max(1, Math.ceil(timeout / 1000))),
      env,
    }), { sandbox: true });
    const separator = stdout && !stdout.endsWith("\n") ? "\n" : "";
    return (stdout + (stderr ? separator + stderr : "")).trimEnd()
      + (exitCode === 0 ? "" : `\n[exit ${exitCode}]`);
  }

  async startProcess(): Promise<never> {
    throw new Error("SandboxPlease SDK 0.5.0 does not support detached commands");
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

  runtimeHandle() { return { provider: PROVIDER, runtimeId: this.id }; }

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
    throw new Error("SandboxPlease SDK 0.5.0 does not support lease renewal");
  }

  async suspend(_input: { kind: SandboxCheckpointKind }): Promise<never> {
    throw new Error("SandboxPlease adapter does not support session suspension");
  }

  async resume(_checkpoint: SandboxCheckpointHandle): Promise<never> {
    throw new Error("SandboxPlease adapter does not support session suspension");
  }

  async checkpoint(_input: { kind: SandboxCheckpointKind }): Promise<never> {
    throw new Error("SandboxPlease adapter does not support session checkpoints");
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

async function prepare(client: SandboxPlease, sandbox: Sandbox): Promise<SandboxPleaseSandbox> {
  const workspaceRoot = workspaceRootFromProbe((await call("probe workspace", () =>
    sandbox.exec("pwd", { check: true, timeout: 30 }), { sandbox: true })).stdout);
  await call("prepare workspace", () => sandbox.exec(
    `${writableDirectory(workspaceRoot)} && ${writableDirectory(PLATFORM_ROOT)}`,
    { check: true, timeout: 30 },
  ), { sandbox: true });
  return new SandboxPleaseSandbox(client, sandbox, workspaceRoot);
}

export const sandboxProvider: SandboxProviderPort<SandboxPleaseSandbox> = {
  async create(ctx, env) {
    const sandbox = env.SANDBOXPLEASE_SANDBOX?.trim() || "auto";
    const template = ctx.image?.reference ?? env.SANDBOX_IMAGE?.trim();
    if (template && /^e2b(?:\/|$)/.test(sandbox)) {
      throw new Error("SandboxPlease cannot use a custom OpenMA container image on E2B");
    }
    const client = await clientFor(env);
    const created = await call("create", () => client.sandboxes.create({
      sandbox,
      ...(template && { template }),
      size: "small",
      timeout: 900,
    }));
    try {
      return await prepare(client, created);
    } catch (error) {
      try {
        await call("clean up", () => created.kill());
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], `SandboxPlease could not prepare or clean up sandbox ${created.id}`);
      }
      throw error;
    }
  },

  async resume(handle, _ctx, env) {
    if (handle.provider !== PROVIDER || !handle.runtimeId) throw new Error("Incompatible SandboxPlease runtime handle");
    const client = await clientFor(env);
    const sandbox = await call("attach", () => client.sandboxes.get(handle.runtimeId), { sandbox: true });
    if (sandbox.status === "killed") throw new SandboxGoneError("SandboxPlease sandbox no longer exists");
    if (sandbox.status === "paused") await call("resume", () => sandbox.resume(), { sandbox: true });
    return prepare(client, sandbox);
  },

  async restore() {
    throw new Error("SandboxPlease adapter does not support session checkpoints");
  },
};

export const sandboxFactory: SandboxFactory = Object.assign(
  (ctx: SandboxFactoryContext, env: SandboxFactoryEnv) => sandboxProvider.create(ctx, env),
  { capabilities: { allocationIsolation: true } },
);
