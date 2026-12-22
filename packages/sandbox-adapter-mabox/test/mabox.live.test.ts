import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type {
  EnvironmentSnapshotRef,
  ResumeRef,
  SandboxHandle,
  SandboxPlan,
} from "@open-managed-agents/sandbox";
import { optionsFromEnvironment } from "../src/index";
import { createMaboxV2Adapter } from "../src/v2";

const LIVE_ENABLED = process.env.MABOX_LIVE_TEST === "1";

function liveScope(sessionId: string) {
  return { workspaceId: "ws-live", environmentId: "env-live", sessionId, workId: sessionId };
}

function livePlan(sessionId: string, image: string): SandboxPlan {
  return {
    from: { image },
    stores: [],
    outputs: { bindingId: `out-${sessionId}`, mountPath: "/mnt/session/outputs" },
    egress: null,
    idleMs: 30_000,
    labels: { workspaceId: "ws-live", sessionId },
  };
}

it.skipIf(!LIVE_ENABLED)(
  "auto-detects guest vsock egress proxy when mabox network policy is configured",
  async () => {
    const connection = optionsFromEnvironment({
      ...process.env,
      MABOX_ALLOWED_HOSTS: "127.0.0.1",
      MABOX_ALLOW_PRIVATE_IPS: "true",
    });
    const adapter = createMaboxV2Adapter({ connection, leaseMs: 120_000 });
    const sessionId = `mabox-proxy-${randomUUID().slice(0, 8)}`;
    const scope = liveScope(sessionId);
    const acquired = await adapter.lifecycle.acquire({
      scope,
      plan: livePlan(sessionId, connection.imageRef),
      signal: new AbortController().signal,
    });
    if (acquired === "gone") throw new Error("unexpected gone");
    try {
      expect(await acquired.runtime.egressUpstreamProxy()).toBe("http://127.0.0.1:8118");
    } finally {
      await adapter.lifecycle.release({ scope, handle: acquired.handle });
    }
  },
  60_000,
);

it.skipIf(!LIVE_ENABLED)(
  "runs real 3-pipe spawnDuplexProcess (Virtio-VSOCK 1024) and pure-env startManagedProcess inside a real microVM",
  async () => {
    const connection = optionsFromEnvironment(process.env);
    const adapter = createMaboxV2Adapter({ connection, leaseMs: 120_000 });
    const sessionId = `mabox-duplex-${randomUUID().slice(0, 8)}`;
    const scope = liveScope(sessionId);
    const acquired = await adapter.lifecycle.acquire({
      scope,
      plan: livePlan(sessionId, connection.imageRef),
      signal: new AbortController().signal,
    });
    if (acquired === "gone") throw new Error("unexpected gone");
    const sb = acquired.runtime;
    try {
      await sb.setEnvVars({
        OMA_CANARY_KEEP: "kept-ok",
        OMA_CANARY_DROP: "must-be-unset",
        OMA_MANAGED_LEAK: "must-not-reach-managed",
      });

      // 1. Real 3-pipe spawnDuplexProcess (JSON-RPC NDJSON + separate stderr + env unset + exit code 7)
      const script = [
        'process.stderr.write("STDERR_READY:" + JSON.stringify({ keep: process.env.OMA_CANARY_KEEP ?? null, drop: process.env.OMA_CANARY_DROP ?? null, extra: process.env.OMA_EXTRA ?? null }) + "\\n");',
        "const chunks = [];",
        'process.stdin.on("data", (c) => chunks.push(c));',
        'process.stdin.on("end", () => {',
        "  const input = Buffer.concat(chunks);",
        "  process.stdout.write(input);",
        "  process.exit(7);",
        "});",
      ].join("\n");

      const proc = await sb.spawnDuplexProcess({
        command: "/usr/bin/node",
        args: ["-e", script],
        env: { OMA_CANARY_DROP: undefined, OMA_EXTRA: "extra-42" },
      });

      const readAll = async (stream: ReadableStream<Uint8Array>): Promise<Buffer> => {
        const reader = stream.getReader();
        const chunks: Buffer[] = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks);
      };

      const stdoutP = readAll(proc.stdout);
      const stderrP = readAll(proc.stderr);
      const payload = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
      const writer = proc.stdin.getWriter();
      await writer.write(payload);
      await writer.close();

      const [stdout, stderr, exit] = await Promise.all([stdoutP, stderrP, proc.exited]);
      expect(stdout.toString("utf8")).toBe(payload.toString("utf8"));
      const stderrLine = stderr.toString("utf8").trim();
      expect(stderrLine.startsWith("STDERR_READY:")).toBe(true);
      expect(JSON.parse(stderrLine.slice("STDERR_READY:".length))).toEqual({
        keep: "kept-ok",
        drop: null,
        extra: "extra-42",
      });
      expect(exit).toEqual({ code: 7, signal: null });
      expect(await proc.confirmSandboxGone!()).toBe(false);

      // 2. Kill terminates a running duplex process cleanly.
      const sleeper = await sb.spawnDuplexProcess({
        command: "/bin/sh",
        args: ["-c", "sleep 60"],
      });
      await sleeper.kill("SIGTERM");
      expect(await sleeper.exited).toEqual({ code: null, signal: "SIGTERM" });

      // 3. startManagedProcess replaces inherited + session env completely via /usr/bin/env -i.
      const managed = await sb.startManagedProcess({
        command: "/usr/bin/node",
        args: [
          "-e",
          'require("fs").writeFileSync("/workspace/managed-env.json", JSON.stringify(process.env));',
        ],
        env: { ONLY_THIS: "pure-managed" },
      });
      const deadline = Date.now() + 15_000;
      while ((await managed.getStatus()) === "running" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await managed.getStatus()).toBe("completed");
      const captured = JSON.parse(await sb.readFile("/workspace/managed-env.json")) as Record<string, string>;
      expect(captured.ONLY_THIS).toBe("pure-managed");
      expect(captured.OMA_MANAGED_LEAK).toBeUndefined();
      expect(captured.HTTPS_PROXY).toBeUndefined();

      await sb.destroy();
      expect(await proc.confirmSandboxGone!()).toBe(true);
    } finally {
      await sb.destroy().catch(() => undefined);
    }
  },
  120_000,
);

it.skipIf(!LIVE_ENABLED)(
  "runs full Sandbox SDK v2 createMaboxV2Adapter lifecycle against a real mabox server",
  async () => {
    const adapter = createMaboxV2Adapter({
      connection: optionsFromEnvironment(process.env),
      leaseMs: 120_000,
    });
    const signal = new AbortController().signal;
    const wsId = `ws-live-${randomUUID().slice(0, 8)}`;
    const sessionId = `sess-v2-${randomUUID().slice(0, 8)}`;
    const scope = { workspaceId: wsId, environmentId: "env-live", sessionId, workId: "work-live" };
    const plan: SandboxPlan = {
      from: { image: optionsFromEnvironment(process.env).imageRef },
      stores: [],
      outputs: { bindingId: "out-live", mountPath: "/mnt/session/outputs" },
      egress: null,
      idleMs: 30_000,
      labels: { workspaceId: wsId, sessionId },
    };

    const ownedHandles: SandboxHandle[] = [];
    let envSnap: EnvironmentSnapshotRef | undefined;
    let cpRef: ResumeRef | undefined;

    try {
      const first = await adapter.lifecycle.acquire({ scope, plan, signal });
      expect(first).not.toBe("gone");
      if (first === "gone") throw new Error("unreachable");
      ownedHandles.push(first.handle);

      // list({ labels }) discovers the active labeled microVM.
      const listed = await adapter.lifecycle.list!({ labels: { workspaceId: wsId }, signal });
      expect(listed.some((item) => item.handle.runtimeId === first.handle.runtimeId)).toBe(true);

      // keepAlive renews lease.
      expect(await adapter.lifecycle.keepAlive({ handle: first.handle, runtime: first.runtime })).toBe("alive");

      // vendor writeFile/readFile + missing file returns null + exec with stdin.
      const marker = `V2_LIVE_${randomUUID()}`;
      await adapter.vendor.writeFile(first.runtime, "/workspace/v2-marker.txt", Buffer.from(marker));
      expect(
        Buffer.from((await adapter.vendor.readFile(first.runtime, "/workspace/v2-marker.txt"))!).toString("utf8"),
      ).toBe(marker);
      expect(await adapter.vendor.readFile(first.runtime, "/workspace/does-not-exist.txt")).toBeNull();
      const piped = await adapter.vendor.exec(first.runtime, "cat", { stdin: `stdin:${marker}` });
      expect(piped.exitCode).toBe(0);
      expect(piped.stdout).toBe(`stdin:${marker}`);

      // snapshotEnvironment -> acquire({ from: { environmentSnapshot } }) boots a clean disk clone.
      envSnap = await adapter.lifecycle.snapshotEnvironment!({
        handle: first.handle,
        runtime: first.runtime,
        signal,
      });
      const cloned = await adapter.lifecycle.acquire({
        scope,
        plan: {
          ...plan,
          from: { environmentSnapshot: envSnap },
          labels: { workspaceId: wsId, sessionId: `sess-v2-clone-${randomUUID().slice(0, 8)}` },
        },
        signal,
      });
      expect(cloned).not.toBe("gone");
      if (cloned === "gone") throw new Error("unreachable");
      ownedHandles.push(cloned.handle);
      expect(cloned.handle.runtimeId).not.toBe(first.handle.runtimeId);
      expect(
        Buffer.from((await adapter.vendor.readFile(cloned.runtime, "/workspace/v2-marker.txt"))!).toString("utf8"),
      ).toBe(marker);

      // pause (kind "self") -> attach wakes the same VM.
      const pausedRef = await adapter.lifecycle.pause({ scope, handle: first.handle, runtime: first.runtime, signal });
      expect(pausedRef.kind).toBe("self");
      const attached = await adapter.lifecycle.attach({ scope, handle: first.handle, signal });
      expect(attached).not.toBe("gone");
      if (attached === "gone") throw new Error("unreachable");
      expect(attached.handle.runtimeId).toBe(first.handle.runtimeId);

      // checkpoint (kind "snapshot") -> resume forks a new VM.
      cpRef = await adapter.lifecycle.checkpoint({ scope, handle: attached.handle, runtime: attached.runtime, signal });
      expect(cpRef.kind).toBe("snapshot");
      const resumedFork = await adapter.lifecycle.resume({ scope, ref: cpRef, plan, signal });
      expect(resumedFork).not.toBe("gone");
      if (resumedFork === "gone") throw new Error("unreachable");
      ownedHandles.push(resumedFork.handle);
      expect(resumedFork.handle.runtimeId).not.toBe(first.handle.runtimeId);

      // Release children first, then parent, then discard snapshots.
      await adapter.lifecycle.release({ scope, handle: resumedFork.handle });
      await adapter.lifecycle.release({ scope, handle: cloned.handle });
      await adapter.lifecycle.release({ scope, handle: first.handle });
      ownedHandles.length = 0;

      expect(await adapter.lifecycle.attach({ scope, handle: first.handle, signal })).toBe("gone");
      expect(await adapter.lifecycle.list!({ labels: { workspaceId: wsId }, signal })).toEqual([]);

      await adapter.lifecycle.discard({ scope, ref: cpRef });
      cpRef = undefined;
      await adapter.lifecycle.deleteEnvironmentSnapshot!({ ref: envSnap });
      envSnap = undefined;
    } finally {
      for (const handle of ownedHandles.reverse()) {
        await adapter.lifecycle.release({ scope, handle }).catch(() => undefined);
      }
      if (cpRef) await adapter.lifecycle.discard({ scope, ref: cpRef }).catch(() => undefined);
      if (envSnap) await adapter.lifecycle.deleteEnvironmentSnapshot!({ ref: envSnap }).catch(() => undefined);
    }
  },
  240_000,
);
