import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox-port-kit/workspace-root-conformance";
import { createE2BV2Adapter, type E2BV2Module } from "../src/v2";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const plan = {
  from: { image: "oma-template" },
  egress: null,
  stores: [],
  outputs: { bindingId: "out", mountPath: "/mnt/session/outputs" as const },
  idleMs: 60_000,
  labels: { workspaceId: "ws", sessionId: "sess" },
};

describe("E2B v2 ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "e2b",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, string>();
        const commands: Array<{ cmd: string; opts?: Record<string, unknown> }> = [];
        const sb = {
          sandboxId: "sbx-conf",
          commands: {
            run: vi.fn(async (cmd: string, opts?: Record<string, unknown>) => {
              commands.push({ cmd, opts });
              if (cmd === "pwd") {
                return {
                  stdout: observedWorkdir,
                  stderr: probeExitCode ? "probe failed" : "",
                  exitCode: probeExitCode ?? 0,
                };
              }
              return { stdout: "", stderr: "", exitCode: 0 };
            }),
          },
          files: {
            read: vi.fn(async (path: string) => {
              const content = files.get(path);
              if (content === undefined) throw new Error(`missing: ${path}`);
              return content;
            }),
            write: vi.fn(async (path: string, data: string | Uint8Array) => {
              files.set(path, typeof data === "string" ? data : new TextDecoder().decode(data));
            }),
          },
          kill: vi.fn(async () => true),
          setTimeout: vi.fn(async () => {}),
          pause: vi.fn(async () => true),
        };
        const sdk: E2BV2Module = {
          Sandbox: {
            create: vi.fn(async () => sb),
            connect: vi.fn(async () => sb),
            kill: vi.fn(async () => true),
            deleteSnapshot: vi.fn(async () => true),
            list: vi.fn(() => ({ hasNext: false, nextItems: async () => [] })),
          } as unknown as E2BV2Module["Sandbox"],
        };
        const adapter = createE2BV2Adapter({
          sdk,
          connection: { apiKey: "k" },
          leaseMs: 120_000,
          maxLifetimeMs: 3_600_000,
          readiness: false,
        });
        const acquired = await adapter.lifecycle.acquire({
          scope,
          plan,
          signal: new AbortController().signal,
        });
        if (acquired === "gone") throw new Error("unexpected gone");
        return {
          sandbox: acquired.runtime,
          assertExecCwd(expectedRoot) {
            const execCall = commands.find((c) => c.cmd === "true");
            expect(execCall?.opts?.cwd).toBe(expectedRoot);
          },
          assertPlatformRootPrepared() {
            expect(commands.some((c) => c.cmd.includes("'/oma'") || c.cmd.includes("/oma"))).toBe(true);
          },
        };
      },
    });
  });
});
