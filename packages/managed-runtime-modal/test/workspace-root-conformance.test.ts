import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox/workspace-root-conformance";
import { createModalProvider, type ModalSandboxSdkPort, type ModalSdkPort } from "../src/modal";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const fence = { ...scope, ownerId: "owner", generation: 1, token: "tok", expiresAt: "2030-01-01T00:00:00.000Z" };

function textStream(text: string): ReadableStream<string> {
  return new ReadableStream({ start(c) { if (text) c.enqueue(text); c.close(); } });
}

describe("Modal provider ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "modal",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, string>();
        const mkDirs: string[] = [];
        const commands: Array<{ command: string[]; workdir?: string }> = [];
        let tags: Record<string, string> = {};
        const sb: ModalSandboxSdkPort = {
          sandboxId: "sb-conf",
          filesystem: {
            makeDirectory: vi.fn(async (p) => { mkDirs.push(p); }),
            readText: vi.fn(async (p) => {
              const v = files.get(p);
              if (v === undefined) throw new Error(`missing: ${p}`);
              return v;
            }),
            readBytes: vi.fn(async (p) => new TextEncoder().encode(files.get(p) ?? "")),
            writeText: vi.fn(async (data, p) => { files.set(p, data); }),
            writeBytes: vi.fn(async (data, p) => { files.set(p, new TextDecoder().decode(data as Uint8Array)); }),
          },
          exec: vi.fn(async (command, opts) => {
            commands.push({ command, workdir: opts?.workdir });
            if (command.at(-1) === "pwd") {
              return {
                stdin: new WritableStream(),
                stdout: textStream(observedWorkdir),
                stderr: textStream(probeExitCode ? "probe failed" : ""),
                wait: async () => probeExitCode ?? 0,
              };
            }
            return {
              stdin: new WritableStream(),
              stdout: textStream(""),
              stderr: textStream(""),
              wait: async () => 0,
            };
          }),
          poll: async () => null,
          getTags: async () => tags,
          setTags: async (t) => { tags = t; },
          updateNetworkPolicy: async () => {},
          detach: () => {},
          terminate: async () => {},
        };
        const sdk: ModalSdkPort = {
          findByName: async () => null,
          create: async (input) => { tags = input.tags; return sb; },
          fromId: async () => sb,
        };
        const provider = createModalProvider({
          client: sdk,
          appName: "openma",
          image: "node:22-slim",
          workspaceVolumeName: "vol",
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
            expect(commands.find((c) => c.command.at(-1) === "true")?.workdir).toBe(expectedRoot);
          },
          assertPlatformRootPrepared() {
            expect(mkDirs).toContain("/oma");
          },
        };
      },
    });
  });
});
