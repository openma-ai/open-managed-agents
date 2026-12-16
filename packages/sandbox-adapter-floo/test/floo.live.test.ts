import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { SandboxPlan } from "@open-managed-agents/sandbox";
import { optionsFromEnvironment } from "../src/floo";
import { createFlooV2Adapter } from "../src/v2";

// Live certification against the real Floo service (CONTRIBUTING.md
// "Sandbox provider adapters"). Opt-in and disabled by default:
//   FLOO_KEY=... pnpm --filter @open-managed-agents/sandbox-adapter-floo test:live
const LIVE_ENABLED = process.env.FLOO_LIVE_TEST === "1";

it.skipIf(!LIVE_ENABLED)(
  "runs the Sandbox SDK v2 lifecycle against a real Floo sandbox",
  async () => {
    const connection = optionsFromEnvironment(process.env);
    const adapter = createFlooV2Adapter({ connection });
    const marker = `OMA_FLOO_LIVE_${randomUUID()}`;
    const plan: SandboxPlan = {
      from: { image: connection.imageRef ?? "debian:bookworm-slim" },
      egress: null,
      stores: [],
      outputs: {} as SandboxPlan["outputs"],
      idleMs: 60_000,
      labels: { workspaceId: "live-test", sessionId: `floo-live-${randomUUID().slice(0, 8)}` },
    };
    const signal = new AbortController().signal;
    const acquired = await adapter.lifecycle.acquire({ scope: {} as never, plan, signal });
    if (acquired === "gone") throw new Error("acquire returned gone");
    try {
      const runtime = acquired.runtime;
      expect((await runtime.exec("uname -s")).trim()).toBe("Linux");
      expect(await runtime.exec(`printf '%s' '${marker}'`)).toBe(marker);
      expect(await runtime.exec("printf out; printf err >&2; exit 7")).toBe("out\nerr\n[exit 7]");

      await runtime.writeFile("/workspace/check.txt", marker);
      expect(await runtime.readFile("/workspace/check.txt")).toBe(marker);
      const binary = Uint8Array.of(0, 255, 1, 0, 10, 13, 194, 169);
      await runtime.writeFileBytes("/workspace/check.bin", binary);
      expect(await runtime.readFileBytes("/workspace/check.bin")).toEqual(binary);

      const proc = await runtime.spawnDuplexProcess({ command: "/bin/cat" });
      const writer = proc.stdin.getWriter();
      await writer.write(new TextEncoder().encode(marker));
      await writer.close();
      expect(await new Response(proc.stdout).text()).toBe(marker);
      await expect(proc.exited).resolves.toMatchObject({ code: 0 });

      const checkpoint = await adapter.lifecycle.checkpoint({
        scope: {} as never, runtime, handle: acquired.handle, signal,
      });
      const restored = await adapter.lifecycle.resume({
        scope: {} as never, ref: checkpoint, plan, signal,
      });
      if (restored === "gone") throw new Error("resume from checkpoint returned gone");
      try {
        expect(await restored.runtime.readFile("/workspace/check.txt")).toBe(marker);
      } finally {
        await adapter.lifecycle.release({ scope: {} as never, handle: restored.handle });
      }

      const paused = await adapter.lifecycle.pause({
        scope: {} as never, runtime, handle: acquired.handle, signal,
      });
      const resumed = await adapter.lifecycle.resume({
        scope: {} as never, ref: paused, plan, signal,
      });
      if (resumed === "gone") throw new Error("resume from pause returned gone");
      expect(await resumed.runtime.readFile("/workspace/check.txt")).toBe(marker);
    } finally {
      await adapter.lifecycle.release({ scope: {} as never, handle: acquired.handle });
    }
  },
  600_000,
);
