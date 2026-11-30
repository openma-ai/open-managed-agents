import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Boxd, NotFoundError } from "@boxd-sh/sdk";
import { buildAptScript, parseExecResult } from "@open-managed-agents/sandbox";
import { sandboxFactory, type BoxdSandbox } from "../src/index";

const enabled = process.env.OMA_BOXD_CERTIFICATION === "1";

it.skipIf(!enabled)("runs the SDK-backed adapter against real boxd machines", async () => {
  const ctx = { sessionId: `sdk-certification-${randomUUID()}`, workdir: "/workspace" };
  const marker = `OPENMA_BOXD_${randomUUID()}`;
  const binary = Uint8Array.of(0, 255, 1, 0, 10, 13, 194, 169);
  let sandbox: BoxdSandbox | undefined;
  try {
    const started = Date.now();
    sandbox = await sandboxFactory(ctx, process.env) as BoxdSandbox;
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
    sandbox = undefined;
  } finally {
    await sandbox?.destroy().catch(() => undefined);
  }
}, 300_000);

it.skipIf(!enabled)("fails clearly, and creates nothing, with a wrong API key", async () => {
  await expect(sandboxFactory({ sessionId: "bad-key", workdir: "/workspace" }, { ...process.env, BOXD_API_KEY: "not-a-real-key" }))
    .rejects.toThrow(/^boxd create failed: /u);
}, 60_000);
