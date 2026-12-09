import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sandboxProvider } from "../src/index";

it.skipIf(process.env.OMA_SANDBOXPLEASE_CERTIFICATION !== "1")("runs the SDK-backed adapter on E2B", async () => {
  const ctx = { sessionId: `sdk-certification-${randomUUID()}`, workdir: "/workspace" };
  const env = { ...process.env, SANDBOXPLEASE_SANDBOX: "e2b", SANDBOX_IMAGE: undefined };
  const sandbox = await sandboxProvider.create(ctx, env);
  try {
    expect(sandbox.provider).toBe("e2b");
    expect(await sandbox.status()).toBe("running");
    process.stdout.write(`sandbox=${sandbox.id} provider=${sandbox.provider} rate_usd_per_hour=${sandbox.pricePerHour}` + "\n");
    const stdout = await sandbox.exec("printf 'sandboxplease-ok'");
    expect(stdout).toBe("sandboxplease-ok");
    expect(await sandbox.exec("printf out; printf err >&2; exit 7")).toBe("out\nerr\n[exit 7]");
    await sandbox.setEnvVars({ OMA_CERT_ENV: "env-ok" });
    sandbox.registerCommandSecrets("printenv OMA_CERT_SECRET", { OMA_CERT_SECRET: "secret-ok" });
    expect(await sandbox.exec("printenv OMA_CERT_ENV")).toBe("env-ok");
    expect(await sandbox.exec("printenv OMA_CERT_SECRET")).toBe("secret-ok");
    expect(await sandbox.exec("sh -c 'printenv OMA_CERT_SECRET' || true")).toBe("");
    process.stdout.write(`exec=${stdout}` + "\n");

    await sandbox.writeFile("cert/nested/check.txt", stdout);
    const binary = Uint8Array.of(0, 255, 1, 0, 10, 13);
    await sandbox.writeFileBytes("cert/check.bin", binary);
    expect(await sandbox.readFileBytes("cert/check.bin")).toEqual(binary);
    await expect(sandbox.readFile("cert/missing")).rejects.toThrow(/SandboxPlease read file failed|No such file/);
    expect(await sandbox.status()).toBe("running");
    await sandbox.mountSessionOutputs();
    await sandbox.writeFile("/mnt/session/outputs/report.txt", stdout);
    const attached = await sandboxProvider.resume(sandbox.runtimeHandle(), ctx, env);
    expect(await attached.readFile("cert/nested/check.txt")).toBe(stdout);
    expect(await attached.readFile("/mnt/session/outputs/report.txt")).toBe(stdout);
    process.stdout.write("files=text,binary,session-outputs; reattach=ok\n");
  } finally {
    await sandbox.destroy();
  }
  expect(await sandbox.status()).toBe("stopped");
  process.stdout.write("cleanup=stopped\n");
}, 180_000);
