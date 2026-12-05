import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  executeSandboxLocalTool,
  isSandboxLocalTool,
  modelFacingError,
  SANDBOX_LOCAL_TOOLS,
  ToolFailureError,
  type SandboxPort,
} from "@open-managed-agents/agent-harness/sandbox-local-tools";

const DEFAULT_WORKSPACE_PATH = "/workspace";
const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_IDLE_MS = 5_000;
const DEFAULT_POLL_MS = 250;
const DEFAULT_LIMIT = 4;
const COMPLETE_MAX_ATTEMPTS = 3;
const PROCESS_KILL_GRACE_MS = 2_000;

interface PullToolRequestFence {
  requestId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  ownerId: string;
  generation: number;
  expiresAt: string;
}

interface PullToolLease {
  request: {
    id: string;
    toolUseId: string;
    toolName: string;
    args: unknown;
  };
  fence: PullToolRequestFence;
}

export interface NodeToolWorkerOptions {
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
  const forceTimer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }, PROCESS_KILL_GRACE_MS);
  forceTimer.unref();
}

/**
 * Local POSIX filesystem + `bash -c` implementation of `SandboxPort` for
 * the in-sandbox pull worker process (`OPENMA_WORK_MODE=tool-worker`).
 */
export function createLocalProcessSandboxPort(
  workspaceRoot: string,
  signal?: AbortSignal,
): SandboxPort & { listFiles(dir?: string): Promise<string[]> } {
  const resolveTarget = (filePath: string): string =>
    isAbsolute(filePath) ? filePath : resolve(workspaceRoot, filePath);

  return {
    resolveWorkspaceRoot: async () => workspaceRoot,

    exec: (command: string, timeoutMs = 120_000) =>
      new Promise<string>((resolveExec, rejectExec) => {
        if (signal?.aborted) {
          rejectExec(signal.reason instanceof Error ? signal.reason : new Error("Tool execution aborted"));
          return;
        }
        const child = spawn("bash", ["-c", command], {
          cwd: workspaceRoot,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let settled = false;
        let timedOut = false;
        let aborted = false;

        child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

        const onAbort = () => {
          aborted = true;
          killProcessGroup(child.pid);
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        const timer = setTimeout(() => {
          timedOut = true;
          killProcessGroup(child.pid);
        }, timeoutMs);
        timer.unref();

        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };

        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectExec(err);
        });

        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (aborted) {
            rejectExec(signal?.reason instanceof Error ? signal.reason : new Error("Tool execution aborted"));
            return;
          }
          if (timedOut) {
            rejectExec(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s: ${command.slice(0, 100)}`));
            return;
          }
          const out = Buffer.concat(stdoutChunks).toString("utf8");
          const err = Buffer.concat(stderrChunks).toString("utf8");
          resolveExec(`exit=${code ?? -1}\n${out}${err ? "\nstderr: " + err : ""}`);
        });
      }),

    readFile: async (filePath: string) => readFile(resolveTarget(filePath), "utf8"),

    readFileBytes: async (filePath: string) => new Uint8Array(await readFile(resolveTarget(filePath))),

    writeFile: async (filePath: string, content: string) => {
      const target = resolveTarget(filePath);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
      return `Written ${Buffer.byteLength(content, "utf8")} bytes to ${target}`;
    },

    writeFileBytes: async (filePath: string, bytes: Uint8Array) => {
      const target = resolveTarget(filePath);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
      return `Written ${bytes.byteLength} bytes to ${target}`;
    },

    listFiles: async (dir?: string) => {
      const base = dir ? resolveTarget(dir) : workspaceRoot;
      const results: string[] = [];
      const walk = async (current: string): Promise<void> => {
        const entries = await readdir(current, { withFileTypes: true });
        for (const entry of entries) {
          const full = resolve(current, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else {
            results.push(relative(base, full));
          }
        }
      };
      await walk(base);
      return results.sort();
    },
  };
}

function parsePositiveIntEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: number,
  allowZero = false,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || (allowZero ? parsed < 0 : parsed <= 0)) {
    throw new Error(`${key} must be a ${allowZero ? "non-negative" : "positive"} integer`);
  }
  return parsed;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function completeWithRetry(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  headers: Record<string, string>,
  payload: unknown,
  signal?: AbortSignal,
): Promise<void> {
  const body = JSON.stringify(payload);
  for (let attempt = 0; attempt < COMPLETE_MAX_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) return;
    try {
      const res = await fetchImpl(url, { method: "POST", headers, body, signal });
      if (res.ok || res.status === 401 || res.status === 403 || res.status === 409) {
        return;
      }
      if (res.status >= 400 && res.status < 500) {
        return;
      }
    } catch {
      if (signal?.aborted) return;
    }
    if (attempt + 1 < COMPLETE_MAX_ATTEMPTS) {
      await sleep(Math.min(1_000, 150 * 2 ** attempt), signal);
    }
  }
}

/**
 * Pull-worker loop running inside the sandbox container (`OPENMA_WORK_MODE=tool-worker`).
 * Claims, heartbeats, executes locally, and completes ONLY allowlisted `sandbox_local` tools.
 */
export async function runNodeToolWorker(options: NodeToolWorkerOptions = {}): Promise<void> {
  const env = options.environment ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const outerSignal = options.signal;

  const rawOrigin = env.OPENMA_CONTROL_PLANE_URL?.trim();
  if (!rawOrigin) throw new Error("OPENMA_CONTROL_PLANE_URL is required for tool-worker mode");
  let origin: string;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("invalid protocol");
    }
    origin = parsed.origin;
  } catch {
    throw new Error("OPENMA_CONTROL_PLANE_URL must be an HTTP(S) URL");
  }

  const sessionId = env.OPENMA_SESSION_ID?.trim();
  if (!sessionId) throw new Error("OPENMA_SESSION_ID is required for tool-worker mode");

  const token = env.OPENMA_TOOL_WORKER_TOKEN?.trim();
  if (!token || !token.startsWith("oma_tw_v1.")) {
    throw new Error("OPENMA_TOOL_WORKER_TOKEN (oma_tw_v1.*) is required for tool-worker mode");
  }

  const workspacePath = env.OPENMA_WORKSPACE_PATH?.trim() || DEFAULT_WORKSPACE_PATH;
  const leaseTtlMs = parsePositiveIntEnv(env, "OPENMA_TOOL_WORKER_LEASE_TTL_MS", DEFAULT_LEASE_TTL_MS);
  const idleMs = parsePositiveIntEnv(env, "OPENMA_TOOL_WORKER_IDLE_MS", DEFAULT_IDLE_MS, true);
  const pollMs = parsePositiveIntEnv(env, "OPENMA_TOOL_WORKER_POLL_MS", DEFAULT_POLL_MS);
  const limit = parsePositiveIntEnv(env, "OPENMA_TOOL_WORKER_LIMIT", DEFAULT_LIMIT);

  const base = `${origin}/v1/oma/sessions/${encodeURIComponent(sessionId)}/tool-requests`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  const heartbeatIntervalMs = Math.max(1_000, Math.floor(leaseTtlMs / 3));

  const executeLease = async (lease: PullToolLease): Promise<void> => {
    if (!isSandboxLocalTool(lease.request.toolName)) {
      await completeWithRetry(
        fetchImpl,
        `${base}/complete`,
        headers,
        {
          fence: lease.fence,
          result: {
            status: "failed",
            isError: true,
            content: `Tool "${lease.request.toolName}" is not permitted in sandbox-local worker`,
          },
        },
        outerSignal,
      );
      return;
    }

    const leaseController = new AbortController();
    const onOuterAbort = () => leaseController.abort(outerSignal?.reason);
    if (outerSignal?.aborted) return;
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

    let currentFence = lease.fence;
    let lost = false;
    let heartbeatStopped = false;
    let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
    let inFlightHeartbeat: Promise<void> | null = null;

    const stopHeartbeat = () => {
      heartbeatStopped = true;
      if (heartbeatTimer !== null) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const scheduleHeartbeat = () => {
      if (heartbeatStopped || lost || leaseController.signal.aborted) return;
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = null;
        if (heartbeatStopped || lost || leaseController.signal.aborted) return;
        const fenceSnapshot = currentFence;
        const runBeat = fetchImpl(`${base}/heartbeat`, {
          method: "POST",
          headers,
          body: JSON.stringify({ fence: fenceSnapshot, leaseTtlMs }),
          signal: leaseController.signal,
        })
          .then(async (res) => {
            if (res.status === 409 || res.status === 401 || res.status === 403) {
              lost = true;
              stopHeartbeat();
              leaseController.abort(new Error(`Tool lease lost (${res.status})`));
              return;
            }
            if (!res.ok) return;
            const body = (await res.json()) as { type?: string; fence?: PullToolRequestFence };
            if (body.type === "lost") {
              lost = true;
              stopHeartbeat();
              leaseController.abort(new Error("Tool lease lost"));
            } else if (body.type === "renewed" && body.fence) {
              currentFence = body.fence;
            }
          })
          .catch(() => undefined)
          .finally(() => {
            if (inFlightHeartbeat === runBeat) inFlightHeartbeat = null;
            scheduleHeartbeat();
          });
        inFlightHeartbeat = runBeat;
      }, heartbeatIntervalMs);
      heartbeatTimer.unref();
    };

    scheduleHeartbeat();
    const sandbox = createLocalProcessSandboxPort(workspacePath, leaseController.signal);
    let outcome: { status: "succeeded" | "failed"; isError: boolean; content: unknown };
    try {
      const value = await executeSandboxLocalTool(
        sandbox,
        lease.request.toolName,
        lease.request.args,
        { toolCallId: lease.request.toolUseId, abortSignal: leaseController.signal },
      );
      outcome = { status: "succeeded", isError: false, content: value };
    } catch (error) {
      if (lost || leaseController.signal.aborted || outerSignal?.aborted) {
        return;
      }
      const message = error instanceof ToolFailureError ? error.message : `Error: ${modelFacingError(error)}`;
      outcome = { status: "failed", isError: true, content: message };
    } finally {
      stopHeartbeat();
      const pendingBeat = inFlightHeartbeat as Promise<void> | null;
      if (pendingBeat !== null) {
        await pendingBeat.catch(() => undefined);
      }
      outerSignal?.removeEventListener("abort", onOuterAbort);
    }

    if (lost || leaseController.signal.aborted || outerSignal?.aborted) return;
    await completeWithRetry(
      fetchImpl,
      `${base}/complete`,
      headers,
      { fence: currentFence, result: outcome },
      outerSignal,
    );
  };

  let lastActivityAt = Date.now();
  while (!outerSignal?.aborted) {
    let res: Response;
    try {
      res = await fetchImpl(`${base}/claim`, {
        method: "POST",
        headers,
        body: JSON.stringify({ limit, leaseTtlMs, toolNames: SANDBOX_LOCAL_TOOLS }),
        signal: outerSignal,
      });
    } catch {
      if (outerSignal?.aborted) break;
      const remaining = idleMs - (Date.now() - lastActivityAt);
      if (remaining <= 0) break;
      await sleep(Math.min(pollMs, remaining), outerSignal);
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      break;
    }
    if (!res.ok) {
      const remaining = idleMs - (Date.now() - lastActivityAt);
      if (remaining <= 0) break;
      await sleep(Math.min(pollMs, remaining), outerSignal);
      continue;
    }

    const claimed = (await res.json()) as { type?: string; leases?: PullToolLease[] };
    const leases = claimed.type === "claimed" && Array.isArray(claimed.leases) ? claimed.leases : [];
    if (leases.length === 0) {
      const remaining = idleMs - (Date.now() - lastActivityAt);
      if (remaining <= 0) break;
      await sleep(Math.min(pollMs, remaining), outerSignal);
      continue;
    }

    lastActivityAt = Date.now();
    await Promise.all(leases.map((lease) => executeLease(lease)));
    lastActivityAt = Date.now();
  }
}
