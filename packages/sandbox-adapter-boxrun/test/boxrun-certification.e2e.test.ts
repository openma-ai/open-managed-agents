import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SandboxPlan } from "@open-managed-agents/sandbox";

import { optionsFromEnvironment } from "../src/boxrun";
import { BOXRUN_DEFAULT_IMAGE, createBoxRunV2Adapter } from "../src/v2";

// Opt-in: runs against a live `boxlite serve` endpoint configured via BOXRUN_URL.
const enabled = process.env.OMA_BOXRUN_CERTIFICATION === "1" && Boolean(process.env.BOXRUN_URL);

describe.runIf(enabled)("BoxRun Sandbox SDK v2 live certification", () => {
  it("verifies acquire, file I/O, duplex WebSocket stdio, managed process, pause/resume, and release", async () => {
    const sessionId = `cert-${randomUUID()}`;
    const scope = { workspaceId: "ws_cert", environmentId: "env_cert", sessionId, workId: `work_${sessionId}` };
    const plan: SandboxPlan = {
      from: { image: process.env.SANDBOX_IMAGE ?? BOXRUN_DEFAULT_IMAGE },
      egress: null,
      stores: [],
      outputs: { bindingId: `out_${sessionId}`, mountPath: "/mnt/session/outputs" },
      idleMs: 60_000,
      labels: { workspaceId: "ws_cert", sessionId },
    };
    const signal = new AbortController().signal;
    const adapter = createBoxRunV2Adapter({ connection: optionsFromEnvironment(process.env) });
    let handle: { provider: string; runtimeId: string } | undefined;

    try {
      const acquired = await adapter.lifecycle.acquire({ scope, plan, signal });
      if (acquired === "gone") throw new Error("acquire returned gone");
      handle = acquired.handle;
      const runtime = acquired.runtime;

      expect(await runtime.exec("printf ready")).toContain("ready");
      await adapter.vendor.writeFile(runtime, "/workspace/cert.txt", new TextEncoder().encode("retained"));
      expect(new TextDecoder().decode((await adapter.vendor.readFile(runtime, "/workspace/cert.txt"))!)).toBe("retained");
      expect(await adapter.vendor.readFile(runtime, "/workspace/does-not-exist")).toBeNull();

      // Duplex stdio over WebSocket attach
      const proc = await runtime.spawnDuplexProcess({
        command: "/bin/sh",
        args: ["-c", "read line; printf 'out:%s' \"$line\"; printf 'err:%s' \"$line\" >&2; exit 7"],
      });
      const stdout = new Response(proc.stdout).text();
      const stderr = new Response(proc.stderr).text();
      const writer = proc.stdin.getWriter();
      await writer.write(new TextEncoder().encode("ping\n"));
      await writer.close();
      expect(await stdout).toBe("out:ping");
      expect(await stderr).toBe("err:ping");
      expect(await proc.exited).toEqual({ code: 7, signal: null });

      // Managed process clean replacement env
      await runtime.setEnvVars({ SESSION_SECRET: "must-not-leak" });
      const managed = await runtime.startManagedProcess({
        command: "/bin/sh",
        args: ["-c", "env > /workspace/managed.env"],
        env: { WORK_ID: "cert-work" },
      });
      await expect.poll(() => managed.getStatus(), { timeout: 20_000 }).toBe("completed");
      const managedEnv = await runtime.readFile("/workspace/managed.env");
      expect(managedEnv).toContain("WORK_ID=cert-work");
      expect(managedEnv).not.toContain("SESSION_SECRET");

      // Pause + resume retains filesystem
      const ref = await adapter.lifecycle.pause({ scope, runtime, handle, signal });
      expect(ref.kind).toBe("self");
      const resumed = await adapter.lifecycle.resume({ scope, ref, plan, signal });
      if (resumed === "gone") throw new Error("resume returned gone");
      expect(await resumed.runtime.readFile("/workspace/cert.txt")).toBe("retained");

      await adapter.lifecycle.release({ scope, handle });
      handle = undefined;
    } finally {
      if (handle) await adapter.lifecycle.release({ scope, handle }).catch(() => undefined);
    }
  }, 180_000);
});
