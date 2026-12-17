import { spawn } from "node:child_process";
import type { ExecOptions, ExecResult, Sandbox, SandboxPlease } from "sandboxplease";

/** Runs SandboxPlease exec requests in a local shell, so the adapter's own scripts run for real. */
export function localExec(cmd: string, options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", cmd], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: { PATH: process.env.PATH, ...options.env },
    });
    const timer = options.timeout ? setTimeout(() => child.kill("SIGKILL"), options.timeout * 1000) : undefined;
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data: string) => { stdout += data; options.onStdout?.(data); });
    child.stderr.on("data", (data: string) => { stderr += data; options.onStderr?.(data); });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 137 });
    });
  });
}

export function localSandbox(exec: typeof localExec = localExec) {
  const sandbox = {
    id: "sbx_local",
    provider: "local",
    pricePerHour: 0,
    status: "running",
    exec,
    kill: async () => undefined,
  } as unknown as Sandbox;
  const client = { sandboxes: { get: async () => sandbox } } as unknown as SandboxPlease;
  return { sandbox, client };
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}
