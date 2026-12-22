// Opt-in live certification against a real Daytona control plane.
// Run with:
//   OMA_DAYTONA_CERTIFICATION=1 DAYTONA_API_KEY=... pnpm --filter @open-managed-agents/sandbox-adapter-daytona test:certification
import { describe, expect, it } from "vitest";
import type { SandboxPlan } from "@open-managed-agents/sandbox";

import { DAYTONA_DEFAULT_IMAGE, optionsFromEnvironment } from "../src/daytona";
import { createDaytonaV2Adapter } from "../src/v2";

const enabled = process.env.OMA_DAYTONA_CERTIFICATION === "1" && Boolean(process.env.DAYTONA_API_KEY?.trim());

describe.runIf(enabled)("Daytona live Sandbox SDK v2 certification", () => {
  it("runs acquire, duplex stdio, managed process, pause/resume, and release", async () => {
    const connection = optionsFromEnvironment(process.env);
    const adapter = createDaytonaV2Adapter({ connection });
    const signal = new AbortController().signal;
    const scope = {
      workspaceId: "ws_cert",
      environmentId: "env_cert",
      sessionId: `sess_cert_${Date.now()}`,
      workId: "work_cert",
    };
    const plan: SandboxPlan = {
      from: { image: connection.image ?? DAYTONA_DEFAULT_IMAGE },
      egress: null,
      stores: [],
      outputs: { bindingId: "out_cert", mountPath: "/mnt/session/outputs" },
      idleMs: 120_000,
      labels: { workspaceId: scope.workspaceId, sessionId: scope.sessionId },
    };

    const acquired = await adapter.lifecycle.acquire({ scope, plan, signal });
    expect(acquired).not.toBe("gone");
    if (acquired === "gone") throw new Error("expected acquired sandbox");

    try {
      const duplex = await acquired.runtime.spawnDuplexProcess({
        command: "/bin/sh",
        args: ["-c", "read line; printf 'echo:%s\\n' \"$line\""],
      });
      const stdoutP = new Response(duplex.stdout).text();
      const writer = duplex.stdin.getWriter();
      await writer.write(new TextEncoder().encode("hello\n"));
      await writer.close();
      expect(await stdoutP).toContain("echo:hello");
      expect(await duplex.exited).toEqual({ code: 0, signal: null });

      const managed = await acquired.runtime.startManagedProcess({
        command: "/bin/sh",
        args: ["-c", "echo managed-ok"],
        env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" },
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(["running", "completed"]).toContain(await managed.getStatus());

      const paused = await adapter.lifecycle.pause({
        scope,
        runtime: acquired.runtime,
        handle: acquired.handle,
        signal,
      });
      expect(paused.kind).toBe("self");
      const resumed = await adapter.lifecycle.resume({ scope, ref: paused, plan, signal });
      expect(resumed).not.toBe("gone");
    } finally {
      await adapter.lifecycle.release({ scope, handle: acquired.handle });
    }
  }, 180_000);
});
