import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox/workspace-root-conformance";
import {
  createBoxLiteProvider,
  type BoxLiteBoxSdkPort,
  type BoxLiteClientPort,
  type BoxLiteExecutionPort,
} from "../src/boxlite";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const fence = { ...scope, ownerId: "owner", generation: 1, token: "tok", expiresAt: "2030-01-01T00:00:00.000Z" };

function execution(stdout: string, exitCode = 0, stderr = ""): BoxLiteExecutionPort {
  const out = stdout ? [stdout] : [];
  const err = stderr ? [stderr] : [];
  return {
    id: async () => "exec",
    stdin: async () => ({ write: async () => {}, close: async () => {} }),
    stdout: async () => ({ next: async () => out.shift() ?? null }),
    stderr: async () => ({ next: async () => err.shift() ?? null }),
    wait: async () => ({ exitCode }),
    kill: async () => {},
  };
}

describe("BoxLite managed provider ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "boxlite",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, Uint8Array>();
        const execCalls: Array<{ cmd: string; args: string[] }> = [];
        let boxName: string | null = null;
        const box: BoxLiteBoxSdkPort = {
          id: "box-conf",
          get name() { return boxName; },
          info: () => ({ id: "box-conf", name: boxName ?? undefined, state: { status: "Running", running: true } }),
          exec: vi.fn(async (cmd, args) => {
            const argv = args ?? [];
            execCalls.push({ cmd, args: argv });
            if (argv[1] === "pwd") {
              return execution(observedWorkdir, probeExitCode ?? 0, probeExitCode ? "probe failed" : "");
            }
            return execution("", 0);
          }),
          start: async () => {},
          stop: async () => {},
          copyIn: async (src, dst) => { files.set(dst, new Uint8Array(await readFile(src))); },
          copyOut: async (src, dst) => {
            const data = files.get(src);
            if (!data) throw new Error(`missing: ${src}`);
            await writeFile(dst, data);
          },
        };
        const sdk: BoxLiteClientPort = {
          getOrCreate: vi.fn(async (_opts, name) => {
            boxName = name ?? null;
            return { created: true, box };
          }),
          get: async () => box,
          remove: async () => {},
        };
        const provider = createBoxLiteProvider({
          providerId: "litebox",
          client: sdk,
          image: "node:22-slim",
        });
        const runtime = await provider.create(
          { sessionId: scope.sessionId, workdir: "/workspace" },
          {},
          {
            scope,
            fence,
            plan: {
              workspaceStrategy: "retained_runtime",
              outputStrategy: null,
              runtimeCheckpoint: null,
              driver: { type: "ama_worker", process: { command: "worker" } },
            },
            workspace: { bindingId: "ws", mountPath: "/workspace" },
            outputs: null,
            credentialEgress: null,
            environment: { type: "base", identity: "img", artifact: { type: "image", reference: "node:22-slim" } },
            signal: new AbortController().signal,
          },
        );
        return {
          sandbox: runtime,
          assertExecCwd(expectedRoot) {
            expect(execCalls.some((c) => c.args[1] === `cd ${expectedRoot} && true`)).toBe(true);
          },
          assertPlatformRootPrepared() {
            expect(execCalls.some((c) => c.args[1]?.includes("'/oma'"))).toBe(true);
          },
        };
      },
    });
  });
});
