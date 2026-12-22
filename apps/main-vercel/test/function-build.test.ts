import { Buffer } from "node:buffer";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildVercelFunction } from "../scripts/build-function.mjs";

let firstDirectory: string;
let secondDirectory: string;
let firstOutput: string;
let secondOutput: string;
let firstBuild: Awaited<ReturnType<typeof buildVercelFunction>>;
let secondBuild: Awaited<ReturnType<typeof buildVercelFunction>>;

beforeAll(async () => {
  firstDirectory = await mkdtemp(join(import.meta.dirname, "../.test-build-a-"));
  secondDirectory = await mkdtemp(join(import.meta.dirname, "../.test-build-b-"));
  firstOutput = join(firstDirectory, "api.mjs");
  secondOutput = join(secondDirectory, "api.mjs");
  [firstBuild, secondBuild] = await Promise.all([
    buildVercelFunction({ outputFile: firstOutput }),
    buildVercelFunction({ outputFile: secondOutput }),
  ]);
}, 30_000);

afterAll(async () => {
  await Promise.all([firstDirectory, secondDirectory].map((directory) => (
    rm(directory, { recursive: true, force: true })
  )));
});

describe("Vercel Function build", () => {
  it("bundles workspace sources while preserving Vercel's Node dependencies", async () => {
    const source = await readFile(firstOutput, "utf8");
    expect(source).not.toMatch(/(?:from|import\()\s*["']@open-managed-agents\//);
    expect(source).not.toMatch(/(?:from|import\()\s*["']@openma\//);
    expect(source).toContain("@vercel/sandbox");
  });

  it("excludes the disabled Feishu WebSocket runner and @larksuiteoapi/node-sdk", async () => {
    const source = await readFile(firstOutput, "utf8");
    expect(source).not.toContain("@larksuiteoapi/node-sdk");
    expect(source).not.toContain("larksuiteoapi");
    expect(source).not.toContain("WSClient");
    expect(source).not.toContain("EventDispatcher");
    expect(source).toContain("Feishu WebSocket runner is disabled in serverless Vercel deployments");

    const fixtureDirectory = await mkdtemp(join(import.meta.dirname, "../.test-build-feishu-"));
    try {
      const runnerPath = resolve(
        import.meta.dirname,
        "../../../packages/control-plane-node/src/lib/ws-feishu-runner.ts",
      );
      const stubEntry = join(fixtureDirectory, "stub-entry.ts");
      const stubOutput = join(fixtureDirectory, "stub.mjs");
      await writeFile(
        stubEntry,
        `export { startFeishuWsRunner } from ${JSON.stringify(runnerPath)};\n`,
        "utf8",
      );
      await buildVercelFunction({ entryPoint: stubEntry, outputFile: stubOutput });
      const stubModule = await import(`${pathToFileURL(stubOutput).href}?test=${Date.now()}`) as {
        startFeishuWsRunner(): Promise<unknown>;
      };
      await expect(stubModule.startFeishuWsRunner()).rejects.toThrow(
        "Feishu WebSocket runner is disabled in serverless Vercel deployments",
      );

      const directSdkEntry = join(fixtureDirectory, "direct-sdk-entry.ts");
      const directSdkOutput = join(fixtureDirectory, "direct-sdk.mjs");
      await writeFile(
        directSdkEntry,
        'export const loadLark = () => import("@larksuiteoapi/node-sdk");\n',
        "utf8",
      );
      await expect(
        buildVercelFunction({ entryPoint: directSdkEntry, outputFile: directSdkOutput }),
      ).rejects.toThrow(/@larksuiteoapi\/node-sdk is excluded from the serverless Vercel bundle/);
    } finally {
      await rm(fixtureDirectory, { recursive: true, force: true });
    }
  });

  it("is byte-for-byte reproducible and reports the artifact checksum", async () => {
    const [firstBytes, secondBytes] = await Promise.all([
      readFile(firstOutput),
      readFile(secondOutput),
    ]);

    expect(Buffer.compare(firstBytes, secondBytes)).toBe(0);
    expect(firstBuild.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(secondBuild.sha256).toBe(firstBuild.sha256);
    expect(firstBuild.bytes).toBe(firstBytes.byteLength);
    expect(secondBuild.bytes).toBe(secondBytes.byteLength);
    // Soft budget: replacing the unreachable Feishu WebSocket runner
    // (`FEISHU_WS_RUNNER=0` in `src/production.ts`) with a fail-closed ESM stub
    // removes `@larksuiteoapi/node-sdk` and its transitive graph (~1.98 MB),
    // bringing the bundle from ~17.40 MB down to ~15.42 MB. Keep ~1 MB of
    // headroom while catching future accidental bloat or SDK re-inclusion.
    expect(firstBuild.bytes).toBeLessThan(16_500_000);
  });

  it("loads as a Node ESM handler and fails closed without deployment config", async () => {
    const module = await import(`${pathToFileURL(firstOutput).href}?test=${Date.now()}`) as {
      default: { fetch(request: Request): Promise<Response> | Response };
    };
    const response = await module.default.fetch(new Request(
      "http://localhost/api/openma/environment/poll",
    ));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: "cron_not_configured",
    });
  }, 30_000);
});
