#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Harbor Benchmark Evaluation CLI (`bonds/harbor/src/cli.mjs`).
 *
 * Usage:
 *   node bonds/harbor/src/cli.mjs --task bonds/harbor/fixtures/fix-calc-bug --mode oracle --env-bond-url http://127.0.0.1:4100
 *   node bonds/harbor/src/cli.mjs --task bonds/harbor/fixtures/fix-calc-bug --mode agent --env-bond-url http://127.0.0.1:4100 --host-url http://127.0.0.1:8787 --api-key oma_dev_local
 */

import { resolve } from "node:path";
import { runHarborTrial } from "./runner.mjs";

function parseArgs(argv) {
  const opts = {
    task: "",
    mode: "oracle",
    envBondUrl: process.env.OPENMA_ENV_BOND_URL || "",
    hostUrl: process.env.OPENMA_HOST_URL || "",
    apiKey: process.env.OPENMA_API_KEY || "oma_dev_local",
    provider: process.env.OPENMA_PROVIDER || "anthropic",
    model: process.env.OPENMA_MODEL || "claude-sonnet-4-6",
    dockerImage: "",
    persist: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--task" && argv[i + 1]) opts.task = resolve(argv[++i]);
    else if (a === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (a === "--env-bond-url" && argv[i + 1]) opts.envBondUrl = argv[++i];
    else if (a === "--host-url" && argv[i + 1]) opts.hostUrl = argv[++i];
    else if (a === "--api-key" && argv[i + 1]) opts.apiKey = argv[++i];
    else if (a === "--provider" && argv[i + 1]) opts.provider = argv[++i];
    else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (a === "--docker-image" && argv[i + 1]) opts.dockerImage = argv[++i];
    else if (a === "--persist") opts.persist = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node bonds/harbor/src/cli.mjs --task <dir> --mode <oracle|agent> --env-bond-url <url> [--host-url <url>] [--api-key <key>] [--provider <p>] [--model <m>] [--docker-image <img>] [--persist] [--json]",
      );
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.task || !opts.envBondUrl) {
  console.error("Error: --task <dir> and --env-bond-url <url> are required.");
  process.exit(2);
}

const res = await runHarborTrial({
  taskDir: opts.task,
  mode: opts.mode,
  envBondUrl: opts.envBondUrl,
  hostUrl: opts.hostUrl || null,
  apiKey: opts.apiKey,
  agentProvider: opts.provider,
  agentModel: opts.model,
  dockerImage: opts.dockerImage || null,
  persistEvalRun: opts.persist,
});

if (opts.json) {
  console.log(JSON.stringify(res, null, 2));
} else {
  console.log(
    `[Harbor ${res.mode}] task=${res.task_id} phase=${res.phase} sandbox=${res.sandbox_lifecycle} rewards=${JSON.stringify(res.rewards)} atif=${res.trajectory_schema_version || "n/a"} elapsed=${res.elapsed_ms}ms`,
  );
  if (res.error) console.error(`ERROR: ${res.error}`);
}

process.exit(res.ok ? 0 : 1);
