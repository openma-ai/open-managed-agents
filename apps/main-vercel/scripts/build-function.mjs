import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

const applicationRoot = resolve(import.meta.dirname, "..");
const defaultEntryPoint = resolve(applicationRoot, "api/index.ts");
const defaultOutputFile = resolve(applicationRoot, "dist/api.mjs");
const feishuWsRunnerSource = resolve(
  applicationRoot,
  "../../packages/control-plane-node/src/lib/ws-feishu-runner.ts",
);

const FEISHU_WS_RUNNER_DISABLED_STUB = [
  "export async function startFeishuWsRunner() {",
  '  throw new Error("Feishu WebSocket runner is disabled in serverless Vercel deployments");',
  "}",
  "",
].join("\n");

/**
 * Exclude long-lived WebSocket runners that `src/production.ts` unconditionally
 * disables (`OPENMA_PROCESS_MODE=serverless`, `FEISHU_WS_RUNNER=0`). Replacing
 * the unreachable runner module with a fail-closed ESM stub keeps the output
 * 100% self-contained without bundling `@larksuiteoapi/node-sdk` and its
 * transitive dependencies (~1.98 MB) or emitting a dangling external import for
 * Vercel's Node File Trace.
 *
 * @param {string} feishuWsRunnerPath
 * @returns {import("esbuild").Plugin}
 */
function serverlessDisabledRunnersPlugin(feishuWsRunnerPath) {
  return {
    name: "serverless-disabled-runners",
    setup(buildContext) {
      buildContext.onLoad({ filter: /[\\/]ws-feishu-runner\.ts$/ }, async (args) => {
        const canonicalPath = await realpath(args.path).catch(() => resolve(args.path));
        if (canonicalPath !== feishuWsRunnerPath) {
          return undefined;
        }
        return {
          contents: FEISHU_WS_RUNNER_DISABLED_STUB,
          loader: "js",
        };
      });

      buildContext.onResolve({ filter: /^@larksuiteoapi\/node-sdk(?:\/.*)?$/ }, (args) => ({
        errors: [
          {
            text: `${args.path} is excluded from the serverless Vercel bundle; long-lived Feishu WebSocket connections are disabled in Vercel Functions`,
          },
        ],
      }));
    },
  };
}

/**
 * Bundle the TypeScript-exporting OpenMA workspace into one Vercel Function
 * module. Vercel's own packages remain external so their CommonJS/native
 * dependency graphs are traced by the platform instead of rewritten into ESM.
 *
 * @param {{ entryPoint?: string, outputFile?: string }} [options]
 */
export async function buildVercelFunction(options = {}) {
  const entryPoint = resolve(options.entryPoint ?? defaultEntryPoint);
  const outputFile = resolve(options.outputFile ?? defaultOutputFile);
  const temporaryOutput = `${outputFile}.${process.pid}.tmp.mjs`;
  const feishuWsRunnerPath = await realpath(feishuWsRunnerSource).catch(() => feishuWsRunnerSource);

  await mkdir(dirname(outputFile), { recursive: true });
  try {
    await build({
      entryPoints: [entryPoint],
      outfile: temporaryOutput,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      treeShaking: true,
      minify: true,
      keepNames: true,
      legalComments: "none",
      external: ["@vercel/functions", "@vercel/sandbox"],
      plugins: [serverlessDisabledRunnersPlugin(feishuWsRunnerPath)],
      logLevel: "warning",
      metafile: true,
    });
    await rename(temporaryOutput, outputFile);
    const bytes = await readFile(outputFile);
    return {
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } catch (error) {
    await rm(temporaryOutput, { force: true });
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const artifact = await buildVercelFunction();
  console.log(`openma-vercel-bundle bytes=${artifact.bytes} sha256=${artifact.sha256}`);
}
