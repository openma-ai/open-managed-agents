import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox/workspace-root-conformance";
import { createVercelProvider, type VercelSandboxSdkPort, type VercelSdkPort } from "../src/vercel";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const fence = { ...scope, ownerId: "owner", generation: 1, token: "tok", expiresAt: "2030-01-01T00:00:00.000Z" };

describe("Vercel provider ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "vercel",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, Buffer>();
        const mkDirs: string[] = [];
        const commands: Array<{ cmd: string; args?: string[]; cwd?: string }> = [];
        let sandboxName = "";
        let sandboxTags: Record<string, string> | undefined = {};
        const sb: VercelSandboxSdkPort = {
          get name() { return sandboxName; },
          status: "running",
          persistent: true,
          get tags() { return sandboxTags; },
          currentSnapshotId: undefined,
          expiresAt: undefined,
          extendTimeout: vi.fn(async () => {}),
          updateNetworkPolicy: vi.fn(async (p) => p),
          stop: vi.fn(async () => ({})),
          delete: vi.fn(async () => {}),
          mkDir: vi.fn(async (p) => { mkDirs.push(p); }),
          readFileToBuffer: vi.fn(async ({ path }) => files.get(path) ?? null),
          writeFiles: vi.fn(async (entries) => {
            for (const entry of entries) {
              files.set(entry.path, Buffer.from(entry.content));
            }
          }),
          runCommand: vi.fn(async (input: { cmd: string; args?: string[]; cwd?: string }) => {
            commands.push(input);
            if (input.args?.[1] === "pwd") {
              return {
                exitCode: probeExitCode ?? 0,
                stdout: async () => observedWorkdir,
                stderr: async () => (probeExitCode ? "probe failed" : ""),
              };
            }
            return { exitCode: 0, stdout: async () => "", stderr: async () => "" };
          }) as unknown as VercelSandboxSdkPort["runCommand"],
        };
        const sdk: VercelSdkPort = {
          getOrCreate: vi.fn(async (opts) => {
            sandboxName = opts.name;
            sandboxTags = opts.tags;
            return sb;
          }),
          get: vi.fn(async () => sb),
        };
        const provider = createVercelProvider({ client: sdk });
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
            environment: { type: "base", identity: "vercel", artifact: { type: "preinstalled" } },
            signal: new AbortController().signal,
          },
        );
        return {
          sandbox: runtime,
          assertExecCwd(expectedRoot) {
            expect(commands.find((c) => c.args?.[1] === "true")?.cwd).toBe(expectedRoot);
          },
          assertPlatformRootPrepared() {
            expect(mkDirs).toContain("/oma");
          },
        };
      },
    });
  });
});
