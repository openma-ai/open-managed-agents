import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Boxd, NotFoundError } from "@boxd-sh/sdk";
import { buildAptScript, parseExecResult, type SandboxPlan } from "@open-managed-agents/sandbox";
import { optionsFromEnvironment, type BoxdSandbox } from "../src/index";
import { BOXD_DEFAULT_IMAGE, createBoxdV2Adapter } from "../src/v2";

const enabled = process.env.OMA_BOXD_CERTIFICATION === "1";

function certificationPlan(sessionId: string): SandboxPlan {
  return {
    from: { image: BOXD_DEFAULT_IMAGE },
    egress: null,
    stores: [],
    outputs: { bindingId: `outputs_${sessionId}`, mountPath: "/mnt/session/outputs" },
    idleMs: 60_000,
    labels: { workspaceId: "ws_certification", sessionId },
  };
}

function certificationScope(sessionId: string) {
  return { workspaceId: "ws_certification", environmentId: "env_certification", sessionId, workId: `work_${sessionId}` };
}

/** One machine from the v2 adapter, for the runtime checks. */
async function acquireRuntime(env: NodeJS.ProcessEnv, sessionId: string): Promise<BoxdSandbox> {
  const { lifecycle } = createBoxdV2Adapter({ connection: optionsFromEnvironment(env) });
  const acquired = await lifecycle.acquire({
    scope: certificationScope(sessionId), plan: certificationPlan(sessionId), signal: new AbortController().signal,
  });
  if (acquired === "gone") throw new Error("acquire returned gone");
  return acquired.runtime;
}

it.skipIf(!enabled)("runs the SDK-backed runtime against real boxd machines", async () => {
  const sessionId = `sdk-certification-${randomUUID()}`;
  const marker = `OPENMA_BOXD_${randomUUID()}`;
  const binary = Uint8Array.of(0, 255, 1, 0, 10, 13, 194, 169);
  let sandbox: BoxdSandbox | undefined;
  try {
    const started = Date.now();
    sandbox = await acquireRuntime(process.env, sessionId);
    console.log(`boxd machine ${sandbox.id} (${sandbox.name}) ready and prepared in ${Date.now() - started}ms`);
    const client = new Boxd({ apiKey: process.env.BOXD_API_KEY!, ...(process.env.BOXD_REGION ? { region: process.env.BOXD_REGION } : {}) });
    expect(await client.machines.get(sandbox.id)).toMatchObject({ ssh: false, idle: { suspendAfter: 0 } });

    // Commands run in /workspace and report their exit code.
    expect(await sandbox.exec(`printf '%s' '${marker}'`)).toBe(marker);
    expect(await sandbox.exec("pwd")).toBe("/workspace");
    expect(await sandbox.exec("printf out; printf err >&2; exit 7")).toBe("out\nerr\n[exit 7]");
    await sandbox.setEnvVars({ OMA_CERT_VALUE: "a value with spaces" });
    sandbox.registerCommandSecrets("printenv OMA_CERT_SECRET", { OMA_CERT_SECRET: "only-for-prefix" });
    expect(await sandbox.exec("printf '%s' \"$OMA_CERT_VALUE\"")).toBe("a value with spaces");
    expect(await sandbox.exec("printenv OMA_CERT_SECRET")).toBe("only-for-prefix");
    expect(parseExecResult(await sandbox.exec("printenv OMA_CERT_SECRET")).exitCode).toBe(0);
    expect(parseExecResult(await sandbox.exec("echo $OMA_CERT_SECRET; test -n \"$OMA_CERT_SECRET\"")).exitCode).toBe(1);

    // Files: text, binary, relative paths, and a 5 MiB round trip.
    await sandbox.writeFile("sdk-check.txt", marker);
    expect(await sandbox.readFile("/workspace/sdk-check.txt")).toBe(marker);
    await sandbox.writeFileBytes("/workspace/nested/dir/sdk-check.bin", binary);
    expect(await sandbox.readFileBytes("nested/dir/sdk-check.bin")).toEqual(binary);
    const large = randomBytes(5 * 1024 * 1024);
    await sandbox.writeFileBytes("/workspace/large.bin", large);
    const digest = createHash("sha256").update(large).digest("hex");
    expect(await sandbox.exec("sha256sum /workspace/large.bin | cut -d' ' -f1")).toBe(digest);
    expect(createHash("sha256").update(await sandbox.readFileBytes("/workspace/large.bin")).digest("hex")).toBe(digest);
    await sandbox.writeFile("/oma/skills/check.md", "platform root");
    expect(await sandbox.exec("cat /oma/skills/check.md")).toBe("platform root");
    // Files the host writes stay editable by the agent's commands.
    expect(await sandbox.exec("echo more >> /workspace/sdk-check.txt && stat -c %U /workspace/sdk-check.txt")).toBe("boxd");
    await sandbox.writeFile("/mnt/session/outputs/out.txt", "output");
    await sandbox.writeFile("/mnt/memory/notes/a.md", "memory");
    expect(await sandbox.exec("cat /mnt/session/outputs/out.txt /mnt/memory/notes/a.md")).toBe("outputmemory");

    // The Environment's apt packages install with the shared installer script.
    expect(parseExecResult(await sandbox.exec(`${buildAptScript(["cowsay"])} && /usr/games/cowsay -l | head -1`, 240_000)).exitCode).toBe(0);

    // Live duplex stdio, byte-exact, with the process's own exit code.
    const child = await sandbox.spawnDuplexProcess({
      command: "node", args: ["-e", "process.stdin.on('data', b => {process.stdout.write(b); process.stderr.write(b)}); process.stdin.on('end', () => process.exitCode = 7)"],
    });
    const stdout = new Response(child.stdout).arrayBuffer();
    const stderr = new Response(child.stderr).arrayBuffer();
    const writer = child.stdin.getWriter();
    await writer.write(binary);
    await writer.close();
    expect(new Uint8Array(await stdout)).toEqual(binary);
    expect(new Uint8Array(await stderr)).toEqual(binary);
    expect(await child.exited).toEqual({ code: 7, signal: null });

    // kill() stops the remote process.
    const sleeper = await sandbox.spawnDuplexProcess({ command: "sleep", args: ["300"] });
    const sleeperOut = new Response(sleeper.stdout).arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await sleeper.kill();
    expect(await sleeper.exited).toEqual({ code: null, signal: "SIGTERM" });
    expect((await sleeperOut).byteLength).toBe(0);
    await expect.poll(() => sandbox!.exec("ps -eo args | grep -c '^sleep 300$' || true"), { timeout: 10_000 }).toBe("0");

    // A detached process outlives the exec that started it.
    await sandbox.exec("node -e \"require('child_process').spawn('sleep', ['301'], { detached: true, stdio: 'ignore' }).unref()\"");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await sandbox.exec("ps -eo args | grep -c '^sleep 301$'")).toBe("1");

    // A timed-out command fails and does not keep running.
    expect(await sandbox.exec("sleep 30; echo late", 2_000)).toBe("[exit timeout after 2000ms]");
    await expect.poll(() => sandbox!.exec("ps -eo args | grep -c '^sleep 30$' || true"), { timeout: 10_000 }).toBe("0");

    // Destroy deletes the machine by id.
    const id = sandbox.id;
    await sandbox.destroy();
    await sandbox.destroy();
    await expect(client.machines.get(id)).rejects.toBeInstanceOf(NotFoundError);
    await client.close();
    sandbox = undefined;
  } finally {
    await sandbox?.destroy().catch(() => undefined);
  }
}, 300_000);

it.skipIf(!enabled)("fails clearly, and creates nothing, with a wrong API key", async () => {
  await expect(acquireRuntime({ ...process.env, BOXD_API_KEY: "not-a-real-key" }, "bad-key"))
    .rejects.toThrow(/^boxd create failed: /u);
}, 60_000);

it.skipIf(!enabled)("runs the Sandbox SDK v2 lifecycle against real boxd machines", async () => {
  const sessionId = `v2-certification-${randomUUID()}`;
  const scope = certificationScope(sessionId);
  const plan = certificationPlan(sessionId);
  const signal = new AbortController().signal;
  const { lifecycle, vendor } = createBoxdV2Adapter({ connection: optionsFromEnvironment(process.env) });
  const client = new Boxd({ apiKey: process.env.BOXD_API_KEY!, ...(process.env.BOXD_REGION ? { region: process.env.BOXD_REGION } : {}) });
  let handle: { provider: string; runtimeId: string } | undefined;
  try {
    let started = Date.now();
    const acquired = await lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("acquire returned gone");
    handle = acquired.handle;
    const runtime = acquired.runtime;
    console.log(`v2 acquire: boxd machine ${handle.runtimeId} ready and prepared in ${Date.now() - started}ms`);
    const machine = await client.machines.get(handle.runtimeId);
    expect(machine.labels).toMatchObject({
      "oma-managed": "true", "oma-workspace-id": "ws_certification", "oma-session-id": sessionId.slice(0, 63), "oma-machine": machine.name,
    });

    // Vendor primitives the port-kit storage and egress defaults use.
    expect(await vendor.exec(runtime, "printf out; printf err >&2; exit 3")).toEqual({ stdout: "out", stderr: "err", exitCode: 3 });
    expect(await vendor.exec(runtime, "wc -c", { stdin: "héllo" })).toMatchObject({ stdout: "6\n", exitCode: 0 });
    await vendor.writeFile(runtime, "/mnt/session/outputs/v2.txt", new TextEncoder().encode("v2 output"));
    expect(new TextDecoder().decode((await vendor.readFile(runtime, "/mnt/session/outputs/v2.txt"))!)).toBe("v2 output");
    expect(await vendor.readFile(runtime, "/workspace/does-not-exist")).toBeNull();
    await vendor.setEnv(runtime, { OMA_V2_SESSION: "session-only" });

    // A managed process gets only its own environment, without Session env.
    const managed = await runtime.startManagedProcess({
      command: "/bin/sh", args: ["-c", "env > /workspace/managed-env.txt"], env: { WORK_ID: "w1" },
    });
    await expect.poll(() => managed.getStatus(), { timeout: 20_000 }).toBe("completed");
    const managedEnv = await runtime.exec("cat /workspace/managed-env.txt");
    expect(managedEnv).toContain("WORK_ID=w1");
    expect(managedEnv).not.toContain("OMA_V2_SESSION");

    // keepAlive and orphan listing find the machine by its Session labels.
    expect(await lifecycle.keepAlive({ runtime, handle })).toBe("alive");
    const listed = await lifecycle.list({ labels: { workspaceId: scope.workspaceId, sessionId }, signal });
    expect(listed.map((item) => item.handle.runtimeId)).toEqual([handle.runtimeId]);
    expect(listed[0]!.labels).toEqual({ workspaceId: scope.workspaceId, sessionId: sessionId.slice(0, 63) });
    expect(await lifecycle.checkpoint({ scope, runtime, handle, signal })).toMatchObject({ kind: "self" });

    // pause hibernates in place; a process and files survive resume.
    await runtime.exec("node -e \"require('child_process').spawn('sleep', ['302'], { detached: true, stdio: 'ignore' }).unref()\"");
    await runtime.exec("echo kept > /workspace/kept.txt");
    started = Date.now();
    const ref = await lifecycle.pause({ scope, runtime, handle, signal });
    expect(ref).toEqual({ provider: "boxd", ref: handle.runtimeId, kind: "self" });
    await expect.poll(async () => (await client.machines.get(handle!.runtimeId)).status, { timeout: 60_000 }).toBe("hibernated");
    console.log(`v2 pause: hibernated in ${Date.now() - started}ms`);
    // A second pause of a hibernated machine leaves it as it is.
    await lifecycle.pause({ scope, runtime, handle, signal });
    expect(await lifecycle.keepAlive({ runtime, handle })).toBe("alive");
    started = Date.now();
    const resumed = await lifecycle.resume({ scope, ref, plan, signal });
    if (resumed === "gone") throw new Error("resume returned gone");
    console.log(`v2 resume: running again in ${Date.now() - started}ms`);
    expect(resumed.handle.runtimeId).toBe(handle.runtimeId);
    expect((await client.machines.get(handle.runtimeId)).status).toBe("running");
    expect(await resumed.runtime.exec("cat /workspace/kept.txt")).toBe("kept");
    expect(await resumed.runtime.exec("ps -eo args | grep -c '^sleep 302$'")).toBe("1");

    // release deletes the machine by id; after it the handle is gone.
    await lifecycle.release({ scope, handle });
    await lifecycle.release({ scope, handle });
    await expect(client.machines.get(handle.runtimeId)).rejects.toBeInstanceOf(NotFoundError);
    // A gone machine fails a command as a lost sandbox.
    await expect(resumed.runtime.exec("true")).rejects.toMatchObject({ name: "SandboxGoneError" });
    expect(await lifecycle.attach({ scope, handle, signal })).toBe("gone");
    expect(await lifecycle.keepAlive({ runtime, handle })).toBe("gone");
    expect(await lifecycle.list({ labels: { sessionId }, signal })).toEqual([]);
    handle = undefined;
  } finally {
    if (handle !== undefined) await lifecycle.release({ scope, handle }).catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}, 300_000);

it.skipIf(!enabled)("deletes the machine when acquire is aborted while it is being made", async () => {
  const sessionId = `abort-certification-${randomUUID()}`;
  const controller = new AbortController();
  const createdIds: string[] = [];
  const sdk = await import("@boxd-sh/sdk");
  // The real SDK, with the signal aborted as soon as create returns: the
  // machine exists and is still being made ready.
  const load = async () => ({
    ...sdk,
    Boxd: class extends sdk.Boxd {
      constructor(options: ConstructorParameters<typeof sdk.Boxd>[0]) {
        super(options);
        const machines = this.machines;
        const create = machines.create.bind(machines);
        machines.create = (async (params: Parameters<typeof create>[0]) => {
          const machine = await create(params);
          createdIds.push(machine.id);
          controller.abort(new Error("certification abort"));
          return machine;
        }) as typeof create;
      }
    },
  }) as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof createBoxdV2Adapter>[0]["load"]>>>;
  const { lifecycle } = createBoxdV2Adapter({ connection: optionsFromEnvironment(process.env), load });
  const client = new Boxd({ apiKey: process.env.BOXD_API_KEY!, ...(process.env.BOXD_REGION ? { region: process.env.BOXD_REGION } : {}) });
  try {
    await expect(lifecycle.acquire({
      scope: certificationScope(sessionId), plan: certificationPlan(sessionId), signal: controller.signal,
    })).rejects.toThrow("certification abort");
    expect(createdIds).toHaveLength(1);
    console.log(`v2 abort: boxd machine ${createdIds[0]} deleted by acquire`);
    await expect(client.machines.get(createdIds[0]!)).rejects.toBeInstanceOf(NotFoundError);
  } finally {
    for (const id of createdIds) await client.machines.delete(id).catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}, 300_000);
