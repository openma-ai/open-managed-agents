import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox-port-kit/workspace-root-conformance";
import { DAYTONA_DEFAULT_IMAGE, type DaytonaClient, type DaytonaSandboxInstance } from "../src/daytona";
import { createDaytonaV2Adapter } from "../src/v2";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const plan = {
  from: { image: DAYTONA_DEFAULT_IMAGE },
  egress: null,
  stores: [],
  outputs: { bindingId: "out", mountPath: "/mnt/session/outputs" as const },
  idleMs: 60_000,
  labels: { workspaceId: "ws", sessionId: "sess" },
};

describe("Daytona v2 ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "daytona",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, Buffer>();
        const commands: Array<{ cmd: string; cwd?: string }> = [];
        const sb: DaytonaSandboxInstance = {
          id: "sb-conf",
          state: "started",
          labels: {},
          process: {
            executeCommand: vi.fn(async (cmd: string, cwd?: string) => {
              commands.push({ cmd, cwd });
              if (cmd === "pwd") {
                return {
                  exitCode: probeExitCode ?? 0,
                  result: observedWorkdir,
                  artifacts: { stdout: observedWorkdir, stderr: probeExitCode ? "probe failed" : "" },
                };
              }
              return { exitCode: 0, result: "", artifacts: { stdout: "", stderr: "" } };
            }),
          },
          fs: {
            uploadFile: vi.fn(async (buf: Buffer, path: string) => { files.set(path, Buffer.from(buf)); }),
            downloadFile: vi.fn(async (path: string) => {
              const buf = files.get(path);
              if (!buf) throw new Error(`missing: ${path}`);
              return buf;
            }),
            createFolder: vi.fn(async () => {}),
          },
        };
        const client: DaytonaClient = {
          create: vi.fn(async () => sb),
          delete: vi.fn(async () => {}),
          get: vi.fn(async () => sb),
        };
        const adapter = createDaytonaV2Adapter({ connection: { apiKey: "k" }, client });
        const acquired = await adapter.lifecycle.acquire({
          scope,
          plan,
          signal: new AbortController().signal,
        });
        if (acquired === "gone") throw new Error("unexpected gone");
        return {
          sandbox: acquired.runtime,
          assertExecCwd(expectedRoot) {
            expect(commands.find((c) => c.cmd === "true")?.cwd).toBe(expectedRoot);
          },
          assertPlatformRootPrepared() {
            expect(commands.some((c) => c.cmd.includes("'/oma'"))).toBe(true);
          },
        };
      },
    });
  });
});
