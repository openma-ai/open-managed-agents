import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Groundbox } from "@groundbox/sdk";
import { sandboxProvider, type GroundboxSandbox } from "../src/index";

// Opt-in: runs against the real Groundbox API with GROUNDBOX_API_KEY and
// deletes every sandbox and snapshot it makes.
it.skipIf(process.env.OMA_GROUNDBOX_CERTIFICATION !== "1")("runs the SDK-backed adapter against real Groundbox", async () => {
  const ctx = { sessionId: `sdk-certification-${randomUUID()}`, workdir: "/workspace" };
  const marker = `OPENMA_GROUNDBOX_${randomUUID()}`;
  const binary = Uint8Array.of(0, 255, 1, 0, 10, 13, 194, 169);
  const api = new Groundbox({ apiKey: process.env.GROUNDBOX_API_KEY });
  const made: string[] = [];
  let snapshot: string | undefined;
  let original: GroundboxSandbox | undefined;
  let attached: GroundboxSandbox | undefined;
  let restored: GroundboxSandbox | undefined;
  try {
    original = await sandboxProvider.create(ctx, process.env);
    made.push(original.id);
    expect(await original.status()).toBe("running");
    const root = await original.resolveWorkspaceRoot();
    expect(root).toMatch(/^\//);
    expect(await original.exec("pwd")).toBe(root);
    expect(await original.exec(`printf '%s' '${marker}'`)).toBe(marker);
    expect(await original.exec("printf out; printf err >&2; exit 7")).toBe("out\nerr\n[exit 7]");
    await original.setEnvVars({ OMA_CERT_ENV: "env-ok" });
    original.registerCommandSecrets("printenv OMA_CERT_SECRET", { OMA_CERT_SECRET: "secret-ok" });
    expect(await original.exec("printenv OMA_CERT_ENV")).toBe("env-ok");
    expect(await original.exec("printenv OMA_CERT_SECRET")).toBe("secret-ok");
    expect(await original.exec("printenv OMA_CERT_SECRET || true")).toBe("secret-ok");
    expect(await original.exec("sh -c 'printenv OMA_CERT_SECRET' || true")).toBe("");

    // Files: text, bytes, relative paths, a missing file is not a lost sandbox.
    await original.writeFile("cert/nested/check.txt", marker);
    expect(await original.readFile(`${root}/cert/nested/check.txt`)).toBe(marker);
    await original.writeFileBytes("/tmp/check.bin", binary);
    expect(await original.readFileBytes("/tmp/check.bin")).toEqual(binary);
    await expect(original.readFile("/no/such/file")).rejects.toThrow(/No such file/);
    expect(await original.status()).toBe("running");

    // Session outputs live on the sandbox's disk for the server to collect.
    await original.mountSessionOutputs({ tenantId: "cert", sessionId: ctx.sessionId });
    await original.writeFile("/mnt/session/outputs/report.txt", marker);
    expect(await original.exec("cd /mnt/session/outputs && find . -type f")).toBe("./report.txt");

    // Background process.
    const process_ = await original.startProcess("echo started; sleep 30");
    await expect.poll(async () => (await process_.getLogs()).stdout, { timeout: 10_000 }).toContain("started");
    expect(await process_.getStatus()).toBe("running");
    await process_.kill("SIGKILL");
    await expect.poll(() => process_.getStatus(), { timeout: 10_000 }).not.toBe("running");

    // Live stdio (ACP harnesses).
    const child = await original.spawnDuplexProcess({
      command: "node",
      args: ["-e", "process.stdin.on('data', b => {process.stdout.write(b); process.stderr.write(b)}); process.stdin.on('end', () => process.exitCode = 7)"],
    });
    const stdout = new Response(child.stdout).arrayBuffer();
    const stderr = new Response(child.stderr).arrayBuffer();
    const writer = child.stdin.getWriter();
    await writer.write(binary);
    await writer.close();
    expect(new Uint8Array(await stdout)).toEqual(binary);
    expect(new Uint8Array(await stderr)).toEqual(binary);
    expect(await child.exited).toEqual({ code: 7, signal: null });
    expect(await child.confirmSandboxGone!()).toBe(false);

    // Lease, then pause with memory kept: a process started before the pause
    // is still running after resume.
    await original.renewLease({ ttlMs: 20 * 60_000 });
    await original.exec("nohup sh -c 'while true; do sleep 1; done' >/dev/null 2>&1 & echo $! > /tmp/survivor.pid");
    const pid = await original.exec("cat /tmp/survivor.pid");
    const checkpoint = await original.suspend({ kind: "memory" });
    expect(await original.status()).toBe("suspended");
    await original.resume(checkpoint);
    expect(await original.status()).toBe("running");
    expect(await original.exec(`kill -0 ${pid} && echo alive`)).toBe("alive");

    // Re-attach by handle, as after a server restart.
    await original.suspend({ kind: "memory" });
    attached = await sandboxProvider.resume(original.runtimeHandle(), ctx, process.env);
    expect(await attached.status()).toBe("running");
    expect(await attached.readFileBytes("/tmp/check.bin")).toEqual(binary);
    expect(await attached.exec(`kill -0 ${pid} && echo alive`)).toBe("alive");

    // Portable snapshot: a new sandbox starts with the files and processes.
    const portable = await attached.checkpoint({ kind: "memory", name: "openma certification" });
    snapshot = portable.checkpointId;
    restored = await sandboxProvider.restore(portable, ctx, process.env);
    made.push(restored.id);
    expect(restored.id).not.toBe(original.id);
    expect(await restored.readFile(`${root}/cert/nested/check.txt`)).toBe(marker);
    expect(await restored.exec(`kill -0 ${pid} && echo alive`)).toBe("alive");
    await sandboxProvider.discard!(portable, process.env);
    snapshot = undefined;

    await restored.destroy();
    expect(await restored.status()).toBe("stopped");
    await original.destroy();
    expect(await original.status()).toBe("stopped");
    expect((await api.get_sandbox(original.id)).status).toMatch(/^(stopping|stopped)$/);
    await expect(sandboxProvider.resume(original.runtimeHandle(), ctx, process.env)).rejects.toThrow(/stopp/);
  } finally {
    if (snapshot) await api.delete_snapshot(snapshot).catch(() => undefined);
    for (const id of made) await api.delete_sandbox(id).catch(() => undefined);
  }
}, 600_000);
