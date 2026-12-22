import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSubprocessSandbox } from "../src/adapters/local-subprocess";
import { verifyWorkspaceRootConformance } from "../src/workspace-root-conformance";

describe("LocalSubprocessSandbox ADR 0016 workspace-root conformance", () => {
  it("passes shared workspace-root and /oma platform-root conformance", async () => {
    await verifyWorkspaceRootConformance({
      name: "local-subprocess",
      async create({ observedWorkdir, probeExitCode }) {
        if (probeExitCode !== undefined && probeExitCode !== 0) {
          throw new Error(`probe failed (${probeExitCode})`);
        }
        const root = await mkdtemp(join(tmpdir(), "oma-local-conformance-"));
        const workdir = join(root, "workspace");
        const sandbox = new LocalSubprocessSandbox({
          workdir,
          workspaceRoot: observedWorkdir,
        });
        return {
          sandbox,
          assertPlatformRootPrepared() {
            expect(existsSync(join(workdir, ".mnt", "oma"))).toBe(true);
          },
          async cleanup() {
            await sandbox.destroy();
            await rm(root, { recursive: true, force: true });
          },
        };
      },
    });
  });
});
