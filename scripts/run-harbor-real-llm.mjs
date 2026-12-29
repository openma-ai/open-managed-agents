#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Real-LLM Harbor Benchmark Runner (`scripts/run-harbor-real-llm.mjs`).
 *
 * Spins up an isolated ephemeral `bonds/env-bond-ts` sandbox bridge + `openma-host --role all`
 * configured with a real frontier LLM provider (`anthropic` | `openai` | `gemini`), executes
 * one or more Harbor tasks under the Z3-proved `harbor_eval_trial_v1` lifecycle (`INV-S23` / `INV-L22`),
 * and writes a structured reward summary + `ATIF-v1.6` trajectory JSON report.
 *
 * Usage:
 *   ANTHROPIC_API_KEY=sk-ant-... node scripts/run-harbor-real-llm.mjs \
 *     --provider anthropic --model claude-sonnet-4-6 \
 *     --task bonds/harbor/fixtures/fix-calc-bug --out /tmp/harbor-report.json
 *
 *   # Offline self-test verifying full harness wiring with Harbor oracle (0 LLM spend):
 *   node scripts/run-harbor-real-llm.mjs --self-test
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DockerSandboxAdapter, startNodeEnvBondServer } from "../bonds/env-bond-ts/src/index.mjs";
import { runHarborTrial } from "../bonds/harbor/src/runner.mjs";

const ROOT = resolve(import.meta.dirname, "..");

const PROVIDER_ENV_KEYS = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  "local-demo": null,
};

function parseArgs(argv) {
  const opts = {
    provider: process.env.OPENMA_LLM_PROVIDER || "anthropic",
    model: process.env.OPENMA_LLM_MODEL || "",
    tasks: [],
    mode: "agent",
    dockerImage: "",
    out: "",
    persist: true,
    selfTest: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--provider" && argv[i + 1]) opts.provider = argv[++i];
    else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (a === "--task" && argv[i + 1]) opts.tasks.push(resolve(argv[++i]));
    else if (a === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (a === "--docker-image" && argv[i + 1]) opts.dockerImage = argv[++i];
    else if (a === "--out" && argv[i + 1]) opts.out = resolve(argv[++i]);
    else if (a === "--no-persist") opts.persist = false;
    else if (a === "--self-test") opts.selfTest = true;
    else if (a === "--help" || a === "-h") opts.help = true;
  }
  if (!opts.model) {
    if (opts.provider === "anthropic") opts.model = "claude-sonnet-4-6";
    else if (opts.provider === "openai") opts.model = "gpt-5.4";
    else if (opts.provider === "gemini") opts.model = "gemini-2.5-pro";
    else opts.model = "local-demo-v2";
  }
  return opts;
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}/healthz`);
}

function resolveHostBinary() {
  const binName = process.platform === "win32" ? "openma-host.exe" : "openma-host";
  execFileSync("cargo", ["build", "-p", "openma-host", "--quiet"], { cwd: ROOT, stdio: "inherit" });
  const targetDir =
    process.env.CARGO_TARGET_DIR ||
    JSON.parse(
      execFileSync("cargo", ["metadata", "--format-version=1", "--no-deps"], {
        cwd: ROOT,
        encoding: "utf8",
      }),
    ).target_directory;
  return join(targetDir, "debug", binName);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "OpenMA v2 Real-LLM Harbor Benchmark Runner",
        "",
        "Usage:",
        "  node scripts/run-harbor-real-llm.mjs --provider <anthropic|openai|gemini> --model <id> --task <dir> [--task <dir2>...] [--docker-image <img>] [--out report.json]",
        "  node scripts/run-harbor-real-llm.mjs --self-test",
        "",
        "Required env vars (for --mode agent):",
        "  anthropic -> ANTHROPIC_API_KEY",
        "  openai    -> OPENAI_API_KEY",
        "  gemini    -> GEMINI_API_KEY",
      ].join("\n"),
    );
    return;
  }

  if (opts.selfTest) {
    opts.mode = "oracle";
    opts.provider = "local-demo";
    opts.model = "local-demo-v2";
    opts.tasks = [resolve(ROOT, "bonds/harbor/fixtures/fix-calc-bug")];
  }

  if (opts.tasks.length === 0) {
    console.error("Error: at least one --task <dir> is required (or pass --self-test).");
    process.exit(2);
  }

  if (!(opts.provider in PROVIDER_ENV_KEYS)) {
    console.error(
      `Error: unsupported --provider '${opts.provider}' (expected anthropic | openai | gemini | local-demo).`,
    );
    process.exit(2);
  }

  const requiredEnv = PROVIDER_ENV_KEYS[opts.provider];
  if (opts.mode === "agent" && requiredEnv && !process.env[requiredEnv]?.trim()) {
    console.error(
      `Error: ${requiredEnv} must be set in the environment to run --mode agent with --provider ${opts.provider}.`,
    );
    process.exit(2);
  }

  const apiKey = `oma_harbor_${Date.now()}`;
  const envPort = await getFreePort();
  const envUrl = `http://127.0.0.1:${envPort}`;
  const hostBin = resolveHostBinary();
  let envProc = null;
  let envServer = null;
  let envWorkdir = null;
  if (opts.dockerImage) {
    envServer = await startNodeEnvBondServer({
      port: envPort,
      provider: "harbor-docker",
      adapter: new DockerSandboxAdapter({ defaultImage: opts.dockerImage }),
    });
  } else {
    envWorkdir = mkdtempSync(join(tmpdir(), "openma-harbor-env-"));
    envProc = spawn(
      hostBin,
      ["--role", "env-bond", "--bind", `127.0.0.1:${envPort}`, "--workdir", envWorkdir],
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
  }

  let hostProc = null;
  let hostUrl = null;
  try {
    await waitForHealth(envUrl);

    if (opts.mode === "agent" || opts.persist) {
      const hostPort = await getFreePort();
      hostUrl = `http://127.0.0.1:${hostPort}`;
      hostProc = spawn(
        hostBin,
        [
          "--role",
          "all",
          "--db",
          "sqlite::memory:",
          "--bind",
          `127.0.0.1:${hostPort}`,
          "--api-key",
          apiKey,
          "--env-bond-url",
          envUrl,
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            OPENMA_LLM_PROVIDER: opts.provider,
            OPENMA_LLM_MODEL: opts.model,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      await waitForHealth(hostUrl);
    }

    const trials = [];
    for (const taskDir of opts.tasks) {
      const res = await runHarborTrial({
        taskDir,
        mode: opts.mode,
        envBondUrl: envUrl,
        hostUrl,
        apiKey,
        agentProvider: opts.provider,
        agentModel: opts.model,
        dockerImage: opts.dockerImage || null,
        persistEvalRun: opts.persist && Boolean(hostUrl),
      });
      trials.push(res);
      console.log(
        `[Harbor ${res.mode}] task=${res.task_id} ok=${res.ok} phase=${res.phase} reward=${res.rewards?.reward ?? "n/a"} atif=${res.trajectory_schema_version || "n/a"} elapsed=${res.elapsed_ms}ms`,
      );
    }

    const passed = trials.filter((t) => t.ok && Number(t.rewards?.reward ?? 0) >= 1).length;
    const avgReward =
      trials.length > 0
        ? trials.reduce((acc, t) => acc + Number(t.rewards?.reward ?? 0), 0) / trials.length
        : 0;
    const report = {
      schema: "openma.harbor.benchmark.v1",
      generated_at: new Date().toISOString(),
      mode: opts.mode,
      provider: opts.provider,
      model: opts.model,
      total_tasks: trials.length,
      passed_tasks: passed,
      mean_reward: Number(avgReward.toFixed(4)),
      trials,
    };

    if (opts.out) {
      mkdirSync(dirname(opts.out), { recursive: true });
      writeFileSync(opts.out, JSON.stringify(report, null, 2), "utf8");
      console.log(`Saved benchmark report -> ${opts.out}`);
    }

    if (opts.selfTest) {
      assert.equal(report.total_tasks, 1);
      assert.equal(report.passed_tasks, 1);
      assert.equal(report.mean_reward, 1);
      assert.ok(trials[0].trial_id, "self-test must return trial_id");
      const bondsRes = await fetch(`${hostUrl}/v1/bonds`, {
        headers: { "x-api-key": apiKey },
      });
      assert.equal(bondsRes.status, 200);
      const bondsJson = await bondsRes.json();
      assert.ok(
        (bondsJson.data || []).some((b) => b.kind === "eval_run" && b.bond_id === trials[0].trial_id),
        "self-test must persist eval_run bond in /v1/bonds",
      );
      console.log("OK scripts/run-harbor-real-llm.mjs --self-test passed.");
    }

    if (passed < trials.length) {
      process.exitCode = 1;
    }
  } finally {
    if (hostProc) hostProc.kill("SIGTERM");
    if (envProc) envProc.kill("SIGTERM");
    if (envServer) envServer.server?.close?.();
    if (envWorkdir) rmSync(envWorkdir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("HARBOR REAL-LLM RUNNER FAILED:", err);
  process.exit(1);
});
