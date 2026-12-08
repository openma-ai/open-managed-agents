import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type {
  EnvironmentSnapshotRef,
  ResumeRef,
  SandboxHandle,
  SandboxPlan,
} from "@open-managed-agents/sandbox";
import { optionsFromEnvironment, sandboxProvider, type MaboxSandbox } from "../src/index";
import { createMaboxV2Adapter } from "../src/v2";

const LIVE_ENABLED = process.env.MABOX_LIVE_TEST === "1";

it.skipIf(!LIVE_ENABLED)(
  "runs full SandboxPort + SandboxRuntimePort + SandboxProviderPort lifecycle against a real mabox server",
  async () => {
    const ctx = { sessionId: `mabox-live-${randomUUID().slice(0, 8)}`, workdir: "/workspace" };
    const marker = `OMA_MABOX_LIVE_${randomUUID()}`;
    const binary = Uint8Array.of(0, 255, 1, 0, 10, 13, 194, 169);
    const owned: MaboxSandbox[] = [];
    let portableCheckpoint: Awaited<ReturnType<MaboxSandbox["checkpoint"]>> | undefined;

    try {
      const original = await sandboxProvider.create(ctx, process.env);
      owned.push(original);

      expect(await original.status()).toBe("running");
      expect(await original.resolveWorkspaceRoot()).toBe("/workspace");
      expect((await original.exec("uname -s")).trim()).toBe("Linux");
      expect(await original.exec(`printf '%s' '${marker}'`)).toBe(marker);
      expect(await original.exec("printf out; printf err >&2; exit 7")).toBe("out\nerr\n[exit 7]");

      await original.setEnvVars({ OMA_TEST_VAR: marker });
      original.registerCommandSecrets("scoped-cmd", { OMA_SCOPED_SECRET: "secret-val" });
      expect((await original.exec('printf "%s" "$OMA_TEST_VAR"')).trim()).toBe(marker);

      // Text + binary file round-trips
      await original.writeFile("/workspace/check.txt", marker);
      expect(await original.readFile("/workspace/check.txt")).toBe(marker);
      await original.writeFileBytes("/workspace/check.bin", binary);
      expect(await original.readFileBytes("/workspace/check.bin")).toEqual(binary);

      // Lease renewal
      await original.renewLease({ ttlMs: 300_000 });

      // Background process + signal
      const proc = await original.startProcess("sleep 30");
      expect(await proc.getStatus()).toBe("running");
      await proc.kill("SIGTERM");

      // Suspend -> resume in place (memory + disk preserved)
      const paused = await original.suspend({ kind: "memory" });
      expect(paused).toMatchObject({ provider: "mabox", scope: "runtime", sourceRuntimeId: original.id });
      expect(await original.status()).toBe("suspended");
      await original.resume(paused);
      expect(await original.status()).toBe("running");
      expect(await original.readFile("/workspace/check.txt")).toBe(marker);
      expect(await original.readFileBytes("/workspace/check.bin")).toEqual(binary);

      // Retained runtime attach by persisted handle
      await original.suspend({ kind: "filesystem" });
      const attached = await sandboxProvider.resume(original.runtimeHandle(), ctx, process.env);
      owned.push(attached);
      expect(attached.id).toBe(original.id);
      expect(await attached.status()).toBe("running");
      expect(await attached.readFile("/workspace/check.txt")).toBe(marker);

      // Portable checkpoint -> mutate original -> restore forks clean pre-mutation VM
      await attached.writeFile("/workspace/snap.txt", `${marker}-before`);
      portableCheckpoint = await attached.checkpoint({
        kind: "filesystem",
        name: `oma-live-${randomUUID().slice(0, 8)}`,
      });
      await attached.writeFile("/workspace/snap.txt", `${marker}-after`);

      const restored = await sandboxProvider.restore(portableCheckpoint, ctx, process.env);
      owned.push(restored);
      expect(restored.id).not.toBe(original.id);
      expect(await restored.status()).toBe("running");
      expect(await restored.readFile("/workspace/snap.txt")).toBe(`${marker}-before`);
      expect(await attached.readFile("/workspace/snap.txt")).toBe(`${marker}-after`);

      // Cleanup child first so checkpoint is unpinned before discard
      await restored.destroy();
      expect(await restored.status()).toBe("stopped");
      await attached.destroy();
      expect(await attached.status()).toBe("stopped");
      await sandboxProvider.discard!(portableCheckpoint, process.env);
      portableCheckpoint = undefined;
    } finally {
      for (const sb of owned.reverse()) {
        await sb.destroy().catch(() => undefined);
      }
      if (portableCheckpoint) {
        await sandboxProvider.discard?.(portableCheckpoint, process.env).catch(() => undefined);
      }
    }
  },
  180_000,
);

it.skipIf(!LIVE_ENABLED)(
  "auto-detects guest vsock egress proxy when mabox network policy is configured",
  async () => {
    const sb = await sandboxProvider.create(
      { sessionId: `mabox-proxy-${randomUUID().slice(0, 8)}`, workdir: "/workspace" },
      {
        ...process.env,
        MABOX_ALLOWED_HOSTS: "127.0.0.1",
        MABOX_ALLOW_PRIVATE_IPS: "true",
      },
    );
    try {
      expect(await sb.egressUpstreamProxy()).toBe("http://127.0.0.1:8118");
    } finally {
      await sb.destroy();
    }
  },
  60_000,
);

it.skipIf(!LIVE_ENABLED)(
  "runs real 3-pipe spawnDuplexProcess (Virtio-VSOCK 1024) and pure-env startManagedProcess inside a real microVM",
  async () => {
    const sb = await sandboxProvider.create(
      { sessionId: `mabox-duplex-${randomUUID().slice(0, 8)}`, workdir: "/workspace" },
      process.env,
    );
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
