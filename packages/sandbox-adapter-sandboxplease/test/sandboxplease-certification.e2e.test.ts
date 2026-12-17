import { randomUUID } from "node:crypto";
import type { ResumeRef, SandboxHandle, SandboxPlan } from "@open-managed-agents/sandbox";
import { SandboxPlease } from "sandboxplease";
import { expect, it } from "vitest";
import { optionsFromEnvironment } from "../src/index";
import { createSandboxPleaseV2Adapter, SANDBOXPLEASE_BASE_IMAGE } from "../src/v2";
import { readAll } from "./local-shell";

const log = (line: string) => process.stdout.write(line + "\n");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it.skipIf(process.env.OMA_SANDBOXPLEASE_CERTIFICATION !== "1")("runs every harness primitive on SandboxPlease pinned to E2B", async () => {
  const connection = optionsFromEnvironment({ ...process.env, SANDBOXPLEASE_SANDBOX: "e2b" });
  const client = new SandboxPlease({ apiKey: connection.apiKey });
  const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 900_000, maxLifetimeMs: 1_800_000, client });
  const { lifecycle, vendor } = adapter;
  const sessionId = `cert-${randomUUID()}`;
  const scope = { workspaceId: "cert", environmentId: "cert", sessionId, workId: sessionId };
  const signal = new AbortController().signal;
  const plan = (from: SandboxPlan["from"]): SandboxPlan => ({
    from,
    egress: null,
    stores: [],
    outputs: { bindingId: "outputs", mountPath: "/mnt/session/outputs" },
    idleMs: 60_000,
    labels: { workspaceId: "cert", sessionId },
  });
  const handles: SandboxHandle[] = [];
  const snapshots: ResumeRef[] = [];
  const acquire = async (from: SandboxPlan["from"]) => {
    const acquired = await lifecycle.acquire({ scope, plan: plan(from), signal });
    if (acquired === "gone") throw new Error("acquire returned gone");
    handles.push(acquired.handle);
    log(`sandbox=${acquired.runtime.id} provider=${acquired.runtime.provider} rate_usd_per_hour=${acquired.runtime.pricePerHour}`);
    return acquired;
  };

  try {
    const { runtime, handle } = await acquire({ image: SANDBOXPLEASE_BASE_IMAGE });
    expect(runtime.provider).toBe("e2b");
    expect(await runtime.status()).toBe("running");

    expect(await runtime.exec("printf ok")).toBe("ok");
    expect(await runtime.exec("printf out; printf err >&2; exit 7")).toBe("out\nerr\n[exit 7]");
    await runtime.setEnvVars({ OMA_CERT_ENV: "env-ok" });
    runtime.registerCommandSecrets("printenv OMA_CERT_SECRET", { OMA_CERT_SECRET: "secret-ok" });
    expect(await runtime.exec("printenv OMA_CERT_ENV")).toBe("env-ok");
    expect(await runtime.exec("printenv OMA_CERT_SECRET")).toBe("secret-ok");
    expect(await runtime.exec("sh -c 'printenv OMA_CERT_SECRET' || true")).toBe("");
    expect((await vendor.exec(runtime, "cat", { stdin: "via stdin" })).stdout).toBe("via stdin");
    log("exec=ok env=ok secrets=ok vendor_stdin=ok");

    const binary = Uint8Array.of(0, 255, 1, 0, 10, 13, 194, 169);
    await runtime.writeFile("cert/nested/check.txt", "text-ok");
    await runtime.writeFileBytes("cert/check.bin", binary);
    expect(await runtime.readFile("cert/nested/check.txt")).toBe("text-ok");
    expect(await runtime.readFileBytes("cert/check.bin")).toEqual(binary);
    expect(await vendor.readFile(runtime, "cert/missing")).toBeNull();
    await runtime.mountSessionOutputs();
    await runtime.writeFile("/mnt/session/outputs/report.txt", "report-ok");
    log("files=text,binary,missing,session-outputs");

    const duplex = await runtime.spawnDuplexProcess({
      command: "/bin/sh",
      args: ["-c", 'while IFS= read -r line; do echo "out:$line"; echo "err:$line" >&2; done; exit 3'],
      env: { OMA_CERT_ENV: undefined },
    });
    const duplexOut = readAll(duplex.stdout);
    const duplexErr = readAll(duplex.stderr);
    const writer = duplex.stdin.getWriter();
    const started = Date.now();
    await writer.write(new TextEncoder().encode('{"jsonrpc":"2.0","id":1}\n'));
    await writer.write(new TextEncoder().encode("dé ✓\n"));
    await writer.close();
    expect(await duplex.exited).toEqual({ code: 3, signal: null });
    expect(await duplexOut).toBe('out:{"jsonrpc":"2.0","id":1}\nout:dé ✓\n');
    expect(await duplexErr).toBe('err:{"jsonrpc":"2.0","id":1}\nerr:dé ✓\n');
    log(`duplex=stdin,stdout,stderr,exit-code round_trip_ms=${Date.now() - started}`);

    const sleeper = await runtime.spawnDuplexProcess({
      command: "/bin/sh",
      args: ["-c", "sleep 600 & echo $! > /tmp/oma-grandchild; wait"],
    });
    for (let i = 0; i < 20 && !await runtime.exec("cat /tmp/oma-grandchild 2>/dev/null || true"); i++) await pause(250);
    await sleeper.kill("SIGTERM");
    expect(await sleeper.exited).toEqual({ code: null, signal: "SIGTERM" });
    const grandchild = 's=$(cut -d" " -f3 "/proc/$(cat /tmp/oma-grandchild)/stat" 2>/dev/null); [ -z "$s" ] || [ "$s" = Z ] && echo gone || echo alive';
    for (let i = 0; i < 20 && await runtime.exec(grandchild) !== "gone"; i++) await pause(250);
    expect(await runtime.exec(grandchild)).toBe("gone");
    log("duplex_kill=SIGTERM grandchild=killed");

    const managed = await runtime.startManagedProcess({
      command: "/bin/sh",
      args: ["-c", "env > /tmp/oma-managed-env"],
      env: { WORKER_TOKEN: "managed-ok" },
    });
    for (let i = 0; i < 60 && await managed.getStatus() === "running"; i++) await new Promise((r) => setTimeout(r, 500));
    expect(await managed.getStatus()).toBe("completed");
    const managedEnv = await runtime.readFile("/tmp/oma-managed-env");
    expect(managedEnv).toContain("WORKER_TOKEN=managed-ok");
    expect(managedEnv).not.toContain("OMA_CERT_ENV");
    log("managed_process=replacement-env");

    const background = await runtime.startProcess("echo bg-ok; sleep 1");
    for (let i = 0; i < 30 && await background.getStatus() === "running"; i++) await new Promise((r) => setTimeout(r, 500));
    expect(await background.getStatus()).toBe("completed");
    expect((await background.getLogs()).stdout).toBe("bg-ok\n");
    const leftover = "ls -A /tmp/oma-processes | wc -l";
    for (let i = 0; i < 20 && await runtime.exec(leftover) !== "0"; i++) await pause(250);
    expect(await runtime.exec(leftover)).toBe("0");
    log("background_process=logs,status process_dirs_left=0");

    expect(await lifecycle.keepAlive({ runtime, handle })).toBe("alive");

    const input = { scope, runtime, handle, signal };
    const checkpoint = await lifecycle.checkpoint(input);
    expect(checkpoint.kind).toBe("snapshot");
    snapshots.push(checkpoint);
    const environment = await lifecycle.snapshotEnvironment!(input);
    snapshots.push({ provider: "sandboxplease", ref: environment.ref, kind: "snapshot" });
    log(`checkpoint=${checkpoint.ref} environment_snapshot=${environment.ref}`);

    const paused = await lifecycle.pause(input);
    expect(paused).toEqual({ provider: "sandboxplease", ref: handle.runtimeId, kind: "self" });
    expect(await runtime.status()).toBe("suspended");
    const woken = await lifecycle.resume({ scope, ref: paused, plan: plan({ image: SANDBOXPLEASE_BASE_IMAGE }), signal });
    if (woken === "gone") throw new Error("resume returned gone");
    expect(await woken.runtime.readFile("cert/nested/check.txt")).toBe("text-ok");
    log("pause=self resume=same-sandbox files-kept");

    const restored = await lifecycle.resume({ scope, ref: checkpoint, plan: plan({ image: SANDBOXPLEASE_BASE_IMAGE }), signal });
    if (restored === "gone") throw new Error("snapshot resume returned gone");
    handles.push(restored.handle);
    expect(restored.handle.runtimeId).not.toBe(handle.runtimeId);
    expect(await restored.runtime.readFile("cert/nested/check.txt")).toBe("text-ok");
    log(`snapshot_resume=${restored.runtime.id} files-kept`);

    const fromEnvironment = await acquire({ environmentSnapshot: environment });
    expect(await fromEnvironment.runtime.readFileBytes("cert/check.bin")).toEqual(binary);
    log("environment_snapshot_acquire=files-kept");

    for (const owned of handles) await lifecycle.release({ scope, handle: owned });
    await lifecycle.release({ scope, handle });
    expect(await lifecycle.attach({ scope, handle, signal })).toBe("gone");
    expect(await runtime.status()).toBe("stopped");
    log("release=idempotent attach_after_release=gone");
  } finally {
    for (const owned of handles) await lifecycle.release({ scope, handle: owned }).catch(() => undefined);
    for (const ref of snapshots) await lifecycle.discard({ scope, ref }).catch(() => undefined);
    for (const owned of handles) {
      const info = (await client.sandboxes.get(owned.runtimeId)).info;
      log(`final sandbox=${info.id} status=${info.status} cost_usd=${info.cost}`);
    }
    log(`cleanup sandboxes_released=${handles.length} snapshots_deleted=${snapshots.map((ref) => ref.ref).join(",")}`);
  }
}, 900_000);
