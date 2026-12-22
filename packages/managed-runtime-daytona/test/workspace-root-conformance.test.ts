import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox/workspace-root-conformance";
import {
  createDaytonaProvider,
  type DaytonaClientPort,
  type DaytonaSandboxSdkPort,
} from "../src/daytona";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };

describe("Daytona managed provider ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "managed-runtime-daytona",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, Uint8Array>();
        const commands: Array<{ command: string; cwd?: string }> = [];
        const sb: DaytonaSandboxSdkPort = {
          id: "sb-conf",
          name: "openma-sess",
          state: "started",
          labels: {
            "openma.environment_id": scope.environmentId,
            "openma.session_id": scope.sessionId,
            "openma.mode": "managed",
          },
          fs: {
            uploadFile: vi.fn(async (bytes, path) => { files.set(path, new Uint8Array(bytes)); }),
            downloadFile: vi.fn(async (path) => {
              const v = files.get(path);
              if (!v) throw new Error(`missing: ${path}`);
              return v;
            }),
            createFolder: vi.fn(async () => {}),
          },
          process: {
            executeCommand: vi.fn(async (command, cwd) => {
              commands.push({ command, cwd });
              if (command === "pwd") {
                return {
                  exitCode: probeExitCode ?? 0,
                  result: observedWorkdir,
                  artifacts: { stdout: observedWorkdir, stderr: probeExitCode ? "probe failed" : "" },
                };
              }
              return { exitCode: 0, result: "", artifacts: { stdout: "", stderr: "" } };
            }),
            createSession: async () => {},
            executeSessionCommand: async () => ({ cmdId: "c1" }),
            getSessionCommandLogs: async () => {},
            getSessionCommand: async () => ({ id: "c1", command: "", exitCode: 0 }),
            sendSessionCommandInput: async () => {},
            deleteSession: async () => {},
          },
          refreshData: async () => {},
          refreshActivity: async () => {},
          start: async () => {},
          stop: async () => {},
          delete: async () => {},
          setLabels: async () => {},
        };
        const client: DaytonaClientPort = {
          get: async () => sb,
          create: async () => sb,
        };
        const provider = createDaytonaProvider(
          client,
          { leaseTtlMs: 60_000, image: "node:22-slim" },
          scope.environmentId,
        );
        const runtime = await provider.create({ sessionId: scope.sessionId, workdir: "/workspace" }, {});
        return {
          sandbox: runtime,
          assertExecCwd(expectedRoot) {
            expect(commands.find((c) => c.command === "true")?.cwd).toBe(expectedRoot);
          },
          assertPlatformRootPrepared() {
            expect(commands.some((c) => c.command.includes("'/oma'"))).toBe(true);
          },
        };
      },
    });
  });
});
