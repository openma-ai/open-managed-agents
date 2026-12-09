import type {
  SandboxDuplexProcessPort,
  SandboxManagedProcessHandle,
  SandboxManagedProcessSpec,
} from "@open-managed-agents/sandbox";

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export interface CleanEnvLaunch {
  readonly command: "/usr/bin/env";
  readonly args: string[];
  readonly cwd?: string;
}

/**
 * Validates a `SandboxManagedProcessSpec` and builds a direct `/usr/bin/env -i`
 * argv vector with zero shell interpolation.
 *
 * Passing `-i --` wipes all inherited/image/session environment variables before
 * setting `spec.env` and executing `spec.command`, matching the
 * `SandboxManagedProcessPort` replacement-environment contract.
 */
export function buildCleanEnvArgv(spec: SandboxManagedProcessSpec): CleanEnvLaunch {
  if (typeof spec.command !== "string" || !spec.command.startsWith("/") || spec.command.includes("\0")) {
    throw new TypeError("Managed process requires an absolute executable");
  }
  if (spec.command.includes("=")) {
    throw new TypeError("Managed process executable path cannot contain '='");
  }
  if (spec.env === null || typeof spec.env !== "object" || Array.isArray(spec.env)) {
    throw new TypeError("Invalid managed process environment");
  }
  const envPairs: string[] = [];
  for (const [key, value] of Object.entries(spec.env)) {
    if (!ENV_KEY_PATTERN.test(key) || typeof value !== "string" || value.includes("\0")) {
      throw new TypeError("Invalid managed process environment");
    }
    envPairs.push(`${key}=${value}`);
  }
  const args = spec.args ?? [];
  if (!Array.isArray(args) || args.some((value) => typeof value !== "string" || value.includes("\0"))) {
    throw new TypeError("Invalid managed process argv");
  }
  if (spec.cwd !== undefined && (typeof spec.cwd !== "string" || spec.cwd.length === 0 || spec.cwd.includes("\0"))) {
    throw new TypeError("Invalid managed process cwd");
  }
  return {
    command: "/usr/bin/env",
    args: ["-i", "--", ...envPairs, spec.command, ...args],
    ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
  };
}

function drainReadable(stream: ReadableStream<Uint8Array>): void {
  const reader = stream.getReader();
  void (async () => {
    try {
      while (!(await reader.read()).done) {
        // Discard managed-process output so pipe buffers never stall the worker.
      }
    } catch {
      // Transport or process closed.
    } finally {
      reader.releaseLock();
    }
  })();
}

/**
 * Implements `SandboxManagedProcessPort.startManagedProcess` on top of any
 * `SandboxDuplexProcessPort` using `/usr/bin/env -i --` so Sandbox SDK v2
 * adapters without a bespoke vendor managed-process API do not have to hand-roll
 * clean-env process launching.
 */
export async function startManagedProcessViaDuplex(
  port: SandboxDuplexProcessPort,
  spec: SandboxManagedProcessSpec,
  options: { idPrefix?: string; defaultCwd?: string } = {},
): Promise<SandboxManagedProcessHandle> {
  const launch = buildCleanEnvArgv(spec);
  const proc = await port.spawnDuplexProcess({
    command: launch.command,
    args: launch.args,
    env: {},
    ...(launch.cwd !== undefined
      ? { cwd: launch.cwd }
      : options.defaultCwd !== undefined
        ? { cwd: options.defaultCwd }
        : {}),
  });

  void proc.stdin.close().catch(() => undefined);
  drainReadable(proc.stdout);
  drainReadable(proc.stderr);

  let status: "running" | "completed" | "failed" = "running";
  void proc.exited.then(
    ({ code, signal }) => {
      status = code === 0 && signal === null ? "completed" : "failed";
    },
    () => {
      status = "failed";
    },
  );

  return {
    id: `${options.idPrefix ?? "managed"}_${crypto.randomUUID()}`,
    pid: 0,
    kill: async (signal: string) => {
      await proc.kill(signal === "SIGKILL" ? "SIGKILL" : "SIGTERM");
    },
    getStatus: async () => status,
  };
}
