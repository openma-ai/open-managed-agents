import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox/workspace-root-conformance";
import { createBlaxelProvider, type BlaxelSandboxSdkPort, type BlaxelSdkPort } from "../src/blaxel";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const fence = { ...scope, ownerId: "owner", generation: 1, token: "tok", expiresAt: "2030-01-01T00:00:00.000Z" };

describe("Blaxel provider ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "blaxel",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, string>();
        const mkDirs: string[] = [];
        const commands: Array<{ command: string; workingDir?: string }> = [];
        const sb: BlaxelSandboxSdkPort = {
          metadata: { name: "", labels: {} },
          status: "DEPLOYED",
          fs: {
            mkdir: vi.fn(async (p) => { mkDirs.push(p); }),
            write: vi.fn(async (p, content) => { files.set(p, content); }),
            writeBinary: vi.fn(async (p, content) => {
              files.set(p, typeof content === "string" ? content : new TextDecoder().decode(content));
            }),
            read: vi.fn(async (p) => {
              const v = files.get(p);
              if (v === undefined) throw new Error(`missing: ${p}`);
              return v;
            }),
            readBinary: vi.fn(async (p) => new Blob([files.get(p) ?? ""])),
          },
          process: {
            exec: vi.fn(async (req) => {
              commands.push({ command: req.command, workingDir: req.workingDir });
              if (req.command === "pwd") {
                return {
                  name: "pwd",
                  pid: "1",
                  status: probeExitCode ? "failed" : "completed",
                  exitCode: probeExitCode ?? 0,
                  stdout: observedWorkdir,
                  stderr: probeExitCode ? "probe failed" : "",
                };
              }
              return { name: "cmd", pid: "2", status: "completed", exitCode: 0, stdout: "", stderr: "" };
            }),
            wait: vi.fn(async () => ({ name: "w", pid: "1", status: "completed", exitCode: 0, stdout: "", stderr: "" })),
            writeStdin: vi.fn(async () => {}),
            closeStdin: vi.fn(async () => {}),
            kill: vi.fn(async () => {}),
          },
          wait: vi.fn(async () => sb),
          archive: vi.fn(async () => sb),
          unarchive: vi.fn(async () => sb),
          delete: vi.fn(async () => {}),
        };
        const sdk: BlaxelSdkPort = {
          createIfNotExists: vi.fn(async (opts) => {
            sb.metadata.name = opts.name;
            sb.metadata.labels = opts.labels;
            return sb;
          }),
          get: vi.fn(async () => sb),
          delete: vi.fn(async () => {}),
          updateNetwork: vi.fn(async () => sb),
        };
        const provider = createBlaxelProvider({ client: sdk, image: "node:22-slim" });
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
            expect(commands.find((c) => c.command === "true")?.workingDir).toBe(expectedRoot);
          },
          assertPlatformRootPrepared() {
            expect(mkDirs).toContain("/oma");
          },
        };
      },
    });
  });
});
