import { promises as fs } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox-port-kit/workspace-root-conformance";
import {
  LITEBOX_DEFAULT_IMAGE,
  type LiteBoxNativeBox,
  type LiteBoxRuntimeClient,
  type LiteBoxStreamExecution,
} from "../src/litebox";
import { createLiteBoxV2Adapter } from "../src/v2";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const plan = {
  from: { image: LITEBOX_DEFAULT_IMAGE },
  egress: null,
  stores: [],
  outputs: { bindingId: "out", mountPath: "/mnt/session/outputs" as const },
  idleMs: 60_000,
  labels: { workspaceId: "ws", sessionId: "sess" },
};

function streamExec(stdout: string, exitCode = 0, stderr = ""): LiteBoxStreamExecution {
  const out = stdout ? [stdout] : [];
  const err = stderr ? [stderr] : [];
  return {
    stdin: async () => ({ write: async () => {}, close: async () => {} }),
    stdout: async () => ({ next: async () => out.shift() ?? null }),
    stderr: async () => ({ next: async () => err.shift() ?? null }),
    wait: async () => ({ exitCode }),
    kill: async () => {},
  };
}

describe("LiteBox v2 ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "litebox",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, Uint8Array>();
        const execCalls: Array<{ cmd: string; args: string[]; cwd: string | null | undefined }> = [];
        const box: LiteBoxNativeBox = {
          id: "box-conf",
          name: "oma-conf",
          info: async () => ({ id: "box-conf", name: "oma-conf", state: { status: "running", running: true } }),
          exec: vi.fn(async (cmd, args, _env, _tty, _user, _timeout, cwd) => {
            const argv = args ?? [];
            execCalls.push({ cmd, args: argv, cwd });
            if (cmd === "sh" && argv[1] === "pwd") {
              return streamExec(observedWorkdir, probeExitCode ?? 0, probeExitCode ? "probe failed" : "");
            }
            return streamExec("", 0);
          }),
          start: async () => {},
          stop: async () => {},
          copyIn: async (hostPath, containerDest) => {
            files.set(containerDest, new Uint8Array(await fs.readFile(hostPath)));
          },
          copyOut: async (containerSrc, hostDest) => {
            const bytes = files.get(containerSrc);
            if (!bytes) throw new Error(`missing: ${containerSrc}`);
            await fs.writeFile(hostDest, bytes);
          },
        };
        const client: LiteBoxRuntimeClient = {
          create: vi.fn(async () => box),
          get: vi.fn(async () => box),
          remove: vi.fn(async () => {}),
        };
        const adapter = createLiteBoxV2Adapter({ client });
        const acquired = await adapter.lifecycle.acquire({
          scope,
          plan,
          signal: new AbortController().signal,
        });
        if (acquired === "gone") throw new Error("unexpected gone");
        return {
          sandbox: acquired.runtime,
          assertExecCwd(expectedRoot) {
            expect(execCalls.find((c) => c.args[1] === "true")?.cwd).toBe(expectedRoot);
          },
          assertPlatformRootPrepared() {
            expect(execCalls.some((c) => c.args[1]?.includes("'/oma'"))).toBe(true);
          },
          async cleanup() {
            await acquired.runtime.destroy();
          },
        };
      },
    });
  });
});
