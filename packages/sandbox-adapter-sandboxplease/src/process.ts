// Live processes over SandboxPlease exec, which has no stdin and no detached
// mode. One exec starts the argv detached in its own process group, with a
// FIFO as stdin and files for stdout/stderr in a private directory; a
// streamed `tail -f --pid` exec carries the output, restarted from the byte
// offset already received when the stream ends early, and one plain `tail`
// drains what is left once the process exited; each stdin write is one exec
// of base64 into the FIFO. The directory is removed once the output is read.
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { ProcessHandle, SandboxDuplexProcess, SandboxDuplexProcessSpec } from "@open-managed-agents/sandbox";

export interface ProcessExecResult { stdout: string; stderr: string; exitCode: number }

/** What the process layer needs from a sandbox. */
export interface ProcessExecutor {
  run(cmd: string, options: {
    env?: Record<string, string>;
    cwd?: string;
    timeoutSeconds: number;
    onStdout?: (data: string) => void;
    onStderr?: (data: string) => void;
  }): Promise<ProcessExecResult>;
  /** True only when the provider confirms the sandbox no longer exists. */
  isGone(): Promise<boolean>;
}

export const PROCESS_ROOT = "/tmp/oma-processes";
const STREAM_SECONDS = 600;
const STDIN_CHUNK_BYTES = 48 * 1024;
const RETRY_WINDOW_MS = 60_000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const SIGNALS: Record<number, string> = { 1: "SIGHUP", 2: "SIGINT", 6: "SIGABRT", 9: "SIGKILL", 11: "SIGSEGV", 13: "SIGPIPE", 15: "SIGTERM" };

export function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// $1 = process directory, then the argv. The holder keeps the FIFO open for
// writing so the process only sees EOF when stdin is closed on purpose.
const RUNNER = [
  'D="$1"; shift',
  'sleep 2147483647 > "$D/in" & echo $! > "$D/holder"',
  'setsid -w "$@" < "$D/in" > "$D/out" 2> "$D/err" & P=$!',
  'echo $P > "$D/pid.tmp"; mv "$D/pid.tmp" "$D/pid"',
  'wait $P; echo $? > "$D/exit.tmp"; mv "$D/exit.tmp" "$D/exit"',
  'kill "$(cat "$D/holder")" 2>/dev/null',
].join("\n");

export interface DetachedProcess { dir: string; pid: number }

export async function launchDetached(
  executor: ProcessExecutor,
  argv: readonly string[],
  options: { cwd: string; env: Record<string, string>; unset?: readonly string[] },
): Promise<DetachedProcess> {
  if (argv.length === 0 || argv.some((part) => typeof part !== "string" || part.includes("\0"))) {
    throw new TypeError("Invalid process argv");
  }
  const dir = `${PROCESS_ROOT}/${randomUUID()}`;
  const unset = options.unset?.length ? ["env", ...options.unset.flatMap((name) => ["-u", name]), "--"] : [];
  const command = [...unset, ...argv].map(quote).join(" ");
  const d = quote(dir);
  const script = [
    "set -e",
    "umask 077",
    `mkdir -p -m 700 ${d} && mkfifo ${d}/in && : > ${d}/out && : > ${d}/err`,
    `printf '%s\\n' ${quote(RUNNER)} > ${d}/run.sh`,
    `cd ${quote(options.cwd)}`,
    `setsid nohup sh ${d}/run.sh ${d} ${command} > /dev/null 2>&1 < /dev/null &`,
    `for i in $(seq 1 100); do [ -s ${d}/pid ] && break; sleep 0.05; done`,
    `cat ${d}/pid`,
  ].join("\n");
  const result = await executor.run(script, { env: options.env, timeoutSeconds: 60 });
  const pid = Number(result.stdout.trim());
  if (result.exitCode !== 0 || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`SandboxPlease could not start the process (exit ${result.exitCode}): ${result.stderr.slice(0, 300)}`);
  }
  return { dir, pid };
}

/** Exit status once the runner recorded it, else `null` while it runs. */
async function readExit(executor: ProcessExecutor, proc: DetachedProcess): Promise<number | null> {
  const d = quote(proc.dir);
  const result = await executor.run(
    `if kill -0 ${proc.pid} 2>/dev/null; then echo running; exit 0; fi
for i in $(seq 1 50); do [ -f ${d}/exit ] && break; sleep 0.1; done
cat ${d}/exit 2>/dev/null || echo lost`,
    { timeoutSeconds: 30 },
  );
  const out = result.stdout.trim();
  if (out === "running") return null;
  const code = Number(out);
  return Number.isSafeInteger(code) ? code : -1;
}

function exitOf(status: number, requested: string | null): { code: number | null; signal: string | null } {
  if (status < 0) return { code: null, signal: requested };
  if (status > 128 && status - 128 in SIGNALS) return { code: null, signal: requested ?? SIGNALS[status - 128]! };
  return { code: status, signal: null };
}

async function signalProcess(executor: ProcessExecutor, proc: DetachedProcess, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
  const name = signal.slice(3);
  await executor.run(`kill -${name} -${proc.pid} 2>/dev/null || kill -${name} ${proc.pid} 2>/dev/null || true`, { timeoutSeconds: 30 });
}

async function removeDir(executor: ProcessExecutor, proc: DetachedProcess): Promise<void> {
  await executor.run(`rm -rf ${quote(proc.dir)}`, { timeoutSeconds: 30 }).catch(() => undefined);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function spawnDuplex(
  executor: ProcessExecutor,
  spec: SandboxDuplexProcessSpec,
  options: { cwd: string; env: Record<string, string> },
): Promise<SandboxDuplexProcess> {
  const env = { ...options.env };
  const unset: string[] = [];
  for (const [name, value] of Object.entries(spec.env ?? {})) {
    if (!ENV_NAME.test(name)) throw new TypeError(`Invalid environment variable name: ${JSON.stringify(name)}`);
    if (value === undefined) {
      delete env[name];
      unset.push(name);
    } else {
      env[name] = value;
    }
  }
  const proc = await launchDetached(executor, [spec.command, ...(spec.args ?? [])], {
    cwd: spec.cwd ?? options.cwd,
    env,
    unset,
  });
  const d = quote(proc.dir);

  const encoder = new TextEncoder();
  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  let stderrController!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({ start(controller) { stdoutController = controller; } });
  const stderr = new ReadableStream<Uint8Array>({ start(controller) { stderrController = controller; } });
  const offsets = { out: 0, err: 0 };
  const deliver = (controller: ReadableStreamDefaultController<Uint8Array>, key: "out" | "err", data: string) => {
    const bytes = encoder.encode(data);
    offsets[key] += bytes.byteLength;
    if (settled || bytes.byteLength === 0) return;
    try {
      controller.enqueue(bytes);
    } catch {
      // The consumer cancelled this stream.
    }
  };

  let settled = false;
  let requested: "SIGTERM" | "SIGKILL" | null = null;
  let resolveExited!: (value: { code: number | null; signal: string | null }) => void;
  let rejectExited!: (error: Error) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    resolveExited = resolve;
    rejectExited = reject;
  });
  void exited.catch(() => undefined);
  const finish = (result: { code: number | null; signal: string | null } | Error) => {
    if (settled) return;
    settled = true;
    for (const controller of [stdoutController, stderrController]) {
      try {
        if (result instanceof Error) controller.error(result);
        else controller.close();
      } catch {
        // Already cancelled by the consumer.
      }
    }
    if (result instanceof Error) rejectExited(result);
    else resolveExited(result);
  };

  const follow = async () => {
    let failingSince: number | null = null;
    while (!settled) {
      const started = Date.now();
      try {
        await executor.run(
          `tail -c +${offsets.out + 1} -s 0.2 -f --pid=${proc.pid} ${d}/out & `
          + `tail -c +${offsets.err + 1} -s 0.2 -f --pid=${proc.pid} ${d}/err >&2; wait`,
          {
            timeoutSeconds: STREAM_SECONDS,
            onStdout: (data) => deliver(stdoutController, "out", data),
            onStderr: (data) => deliver(stderrController, "err", data),
          },
        );
        const status = await readExit(executor, proc);
        if (status !== null) {
          await executor.run(`tail -c +${offsets.out + 1} ${d}/out; tail -c +${offsets.err + 1} ${d}/err >&2`, {
            timeoutSeconds: 60,
            onStdout: (data) => deliver(stdoutController, "out", data),
            onStderr: (data) => deliver(stderrController, "err", data),
          }).catch(() => undefined);
          finish(exitOf(status, requested));
          await removeDir(executor, proc);
          return;
        }
        failingSince = null;
      } catch (error) {
        if (await executor.isGone().catch(() => false)) {
          finish(new Error("SandboxPlease sandbox no longer exists", { cause: error }));
          return;
        }
        // A stream that ran a while ended on the exec time limit, not a fault.
        if (Date.now() - started > 30_000) failingSince = null;
        failingSince ??= Date.now();
        if (Date.now() - failingSince > RETRY_WINDOW_MS) {
          finish(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        await sleep(1_000);
      }
    }
  };
  void follow();

  const stdin = new WritableStream<Uint8Array>({
    write: async (chunk) => {
      for (let start = 0; start < chunk.byteLength; start += STDIN_CHUNK_BYTES) {
        if (settled) throw new Error("cannot write to an exited SandboxPlease process");
        const part = Buffer.from(chunk.subarray(start, start + STDIN_CHUNK_BYTES)).toString("base64");
        const result = await executor.run(
          `printf '%s' '${part}' | timeout 120 sh -c 'base64 -d > "$1"' sh ${d}/in`,
          { timeoutSeconds: 150 },
        );
        if (result.exitCode !== 0) throw new Error(`SandboxPlease process stdin write failed (exit ${result.exitCode})`);
      }
    },
    close: async () => {
      await executor.run(`kill "$(cat ${d}/holder)" 2>/dev/null || true`, { timeoutSeconds: 30 });
    },
    abort: async () => {
      if (settled) return;
      requested = "SIGKILL";
      await signalProcess(executor, proc, "SIGKILL");
    },
  });

  return {
    stdin,
    stdout,
    stderr,
    exited,
    confirmSandboxGone: () => executor.isGone(),
    kill: async (signal = "SIGTERM") => {
      if (settled) return;
      requested = signal;
      await signalProcess(executor, proc, signal);
    },
  };
}

export async function startBackground(
  executor: ProcessExecutor,
  command: string,
  options: { cwd: string; env: Record<string, string> },
): Promise<ProcessHandle> {
  const proc = await launchDetached(executor, ["/bin/sh", "-c", command], options);
  const d = quote(proc.dir);
  let ended: { status: number; logs: { stdout: string; stderr: string } } | undefined;
  const statusOf = (status: number) => (status === 0 ? "completed" : "failed");
  return {
    id: proc.dir.slice(PROCESS_ROOT.length + 1),
    pid: proc.pid,
    kill: async (signal) => {
      if (!ended) await signalProcess(executor, proc, signal === "SIGKILL" ? "SIGKILL" : "SIGTERM");
    },
    getLogs: async () => {
      if (ended) return ended.logs;
      const status = await readExit(executor, proc);
      const logs = {
        stdout: (await executor.run(`cat ${d}/out`, { timeoutSeconds: 60 })).stdout,
        stderr: (await executor.run(`cat ${d}/err`, { timeoutSeconds: 60 })).stdout,
      };
      if (status !== null) {
        ended = { status, logs };
        await removeDir(executor, proc);
      }
      return logs;
    },
    getStatus: async () => {
      if (ended) return statusOf(ended.status);
      const status = await readExit(executor, proc);
      return status === null ? "running" : statusOf(status);
    },
  };
}
