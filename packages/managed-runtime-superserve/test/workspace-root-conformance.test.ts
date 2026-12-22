import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox/workspace-root-conformance";
import { createSuperserveProvider, type SuperserveSandboxSdkPort, type SuperserveSdkPort } from "../src/superserve";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const fence = { ...scope, ownerId: "owner", generation: 1, token: "tok", expiresAt: "2030-01-01T00:00:00.000Z" };

describe("Superserve provider ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "superserve",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, string>();
        const commands: Array<{ command: string; cwd?: string }> = [];
        const metadata: Record<string, string> = {};
        let name = "";
        const sb: SuperserveSandboxSdkPort = {
          id: "sb-conf",
          get name() { return name; },
          status: "active",
          metadata,
          commands: {
            run: vi.fn(async (command, opts) => {
              commands.push({ command, cwd: opts?.cwd });
              if (command === "pwd") {
                return {
                  stdout: observedWorkdir,
                  stderr: probeExitCode ? "probe failed" : "",
                  exitCode: probeExitCode ?? 0,
                  truncated: false,
                };
              }
              return { stdout: "", stderr: "", exitCode: 0, truncated: false };
            }),
            spawn: vi.fn(() => { throw new Error("unused"); }),
          },
          files: {
            write: vi.fn(async (p, content) => {
              files.set(p, typeof content === "string" ? content : new TextDecoder().decode(content as Uint8Array));
            }),
            read: vi.fn(async (p) => new TextEncoder().encode(files.get(p) ?? "")),
            readText: vi.fn(async (p) => {
              const v = files.get(p);
              if (v === undefined) throw new Error(`missing: ${p}`);
              return v;
            }),
          },
          getInfo: async () => ({ id: "sb-conf", name, status: "active", metadata }),
          pause: async () => {},
          resume: async () => {},
          kill: async () => {},
          update: async () => {},
          attachSecret: async () => {},
          detachSecret: async () => {},
        };
        const sdk: SuperserveSdkPort = {
          create: vi.fn(async (opts) => {
            name = opts.name;
            Object.assign(metadata, opts.metadata);
            return sb;
          }),
          connect: vi.fn(async () => sb),
          list: vi.fn(async () => []),
          killById: vi.fn(async () => {}),
        };
        const provider = createSuperserveProvider({ client: sdk });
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
            environment: { type: "base", identity: "ss", artifact: { type: "preinstalled" } },
            signal: new AbortController().signal,
          },
        );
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
