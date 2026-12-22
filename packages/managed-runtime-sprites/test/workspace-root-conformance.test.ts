import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox-port-kit/workspace-root-conformance";
import type { SpriteFilesystemPort, SpriteSdkPort, SpritesClientPort } from "../src/sprites";
import { createSpritesV2Adapter, SPRITES_DEFAULT_IMAGE } from "../src/v2";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const plan = {
  from: { image: SPRITES_DEFAULT_IMAGE },
  egress: null,
  stores: [],
  outputs: { bindingId: "out", mountPath: "/mnt/session/outputs" as const },
  idleMs: 60_000,
  labels: { workspaceId: "ws", sessionId: "sess" },
};

describe("Sprites v2 ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "sprites",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, Uint8Array>();
        const execCalls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
        const fsPort: SpriteFilesystemPort = {
          readFile: (async (path: string, enc?: "utf8" | null) => {
            const bytes = files.get(path);
            if (!bytes) throw new Error(`missing: ${path}`);
            return enc === "utf8" ? new TextDecoder().decode(bytes) : Buffer.from(bytes);
          }) as SpriteFilesystemPort["readFile"],
          writeFile: async (path, data) => {
            files.set(path, typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data));
          },
          mkdir: async () => {},
        };
        const sprite: SpriteSdkPort = {
          name: "oma-sprite-conf",
          status: "running",
          labels: [],
          filesystem: () => fsPort,
          execFileHTTP: vi.fn(async (cmd, args, opts) => {
            execCalls.push({ cmd, args, cwd: opts?.cwd });
            if (cmd === "/bin/sh" && args[1] === "pwd") {
              return {
                stdout: observedWorkdir,
                stderr: probeExitCode ? "probe failed" : "",
                exitCode: probeExitCode ?? 0,
              };
            }
            return { stdout: "", stderr: "", exitCode: 0 };
          }),
          spawn: vi.fn(() => { throw new Error("unused"); }),
          check: async () => ({ status: "running" }),
          updateNetworkPolicy: async () => {},
          closeControlConnection: () => {},
          delete: async () => {},
        };
        const client: SpritesClientPort = {
          getSprite: async () => sprite,
          createSprite: async () => sprite,
          deleteSprite: async () => {},
        };
        const adapter = createSpritesV2Adapter({
          client,
          leaseMs: 120_000,
          lifecycleRetry: { wait: async () => undefined },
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
            expect(execCalls.find((c) => c.args[1] === "true")?.cwd).toBe(expectedRoot);
          },
          assertPlatformRootPrepared() {
            expect(execCalls.some((c) => c.args[1]?.includes("'/oma'"))).toBe(true);
          },
        };
      },
    });
  });
});
