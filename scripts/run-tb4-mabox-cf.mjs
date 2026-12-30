#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Terminal-Bench 4.1 (`v4.1.0`) Live Benchmark Runner
 * on Cloudflare Workers (`openma-v2-worker`) + Mabox Production (`Cloud Run + GCE KVM`).
 *
 * Strictly implements TB4 `schema_version = "1.1"` (`[verifier] environment_mode = "separate"`):
 *   1. Builds `environment/Dockerfile` natively via Mabox `POST /v1/templates` (Golden Snapshot cache)
 *   2. Boots isolated Agent microVM on Mabox Production
 *   3. Drives multi-turn POMDP agent loop on Cloudflare Workers (`SessionDO` + `COMPUTE_OFFLOAD`
 *      Queue self-chaining + `openma_wasm.wasm` + ILVM `episode_step_v1`) calling Mabox directly
 *   4. Extracts ONLY `task.toml` `artifacts` from Agent microVM and destroys Agent microVM (`INV-S23`)
 *   5. Builds `tests/Dockerfile` on Mabox, boots clean separate Verifier microVM, unpacks artifacts,
 *      executes `bash /tests/test.sh`, reads `/logs/verifier/reward.{json,txt}`, destroys Verifier VM
 *   6. Exports ATIF-v1.6 trajectory & exact token/cost usage from Cloudflare Workers
 *
 * Usage:
 *   node scripts/run-tb4-mabox-cf.mjs \
 *     --tasks-root /tmp/terminal-bench-4/tasks \
 *     --tasks music-harmony,cargo-flight-dispatch,bun-sourcemap-leak \
 *     --mode agent \
 *     --out /tmp/tb4-report.json
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  MaboxHttpClient,
  transpileDockerfileToMaboxTemplate,
} from "../bonds/env-bond-ts/src/index.mjs";
import { loadHarborTask, parseHarborRewards } from "../bonds/harbor/src/index.mjs";

const DEFAULT_MABOX_URL = "https://mabox-control-server-vgcmvjlibq-uc.a.run.app";
const DEFAULT_CF_URL = "https://openma-v2-worker.hrhrngxy.workers.dev";
const DEFAULT_STRATIFIED_SUITE = [
  "music-harmony",
  "cargo-flight-dispatch",
  "bun-sourcemap-leak",
  "wal-recovery-ordering",
  "mvcc-lsm-compaction",
  "interleaved-vigenere",
];

function shellQuote(val) {
  return `'${String(val).replaceAll("'", `'\\''`)}'`;
}

async function fetchWithRetry(url, init = {}, maxAttempts = 5) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetch(url, init);
      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  throw lastErr;
}

function loadBenchEnvIfPresent() {
  const envFile = process.env.OPENMA_BENCH_ENV_FILE || join(homedir(), ".config/openma/bench.env");
  if (!existsSync(envFile)) return;
  for (const rawLine of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    const [, key, rawVal] = m;
    if (process.env[key]) continue;
    let val = rawVal.trim();
    if (
      (val.startsWith("'") && val.endsWith("'")) ||
      (val.startsWith('"') && val.endsWith('"'))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

function resolveMaboxToken() {
  const envTok = (process.env.MABOX_CONTROL_API_TOKEN || process.env.OPENMA_MABOX_TOKEN || "").trim();
  if (envTok) return envTok;
  const gcpProject = process.env.MABOX_GCE_PROJECT || "agentspit-494510";
  const secretName = process.env.MABOX_TOKEN_SECRET_NAME || "mabox-control-api-token";
  return execFileSync(
    "gcloud",
    ["secrets", "versions", "access", "latest", `--secret=${secretName}`, `--project=${gcpProject}`],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function parseArgs(argv) {
  const opts = {
    tasksRoot: "/tmp/terminal-bench-4/tasks",
    tasks: [],
    mode: "agent",
    maboxUrl: process.env.MABOX_ENDPOINT || DEFAULT_MABOX_URL,
    cfUrl: process.env.OPENMA_CF_URL || DEFAULT_CF_URL,
    cfApiKey: process.env.OPENMA_CF_API_KEY || process.env.OPENMA_API_KEY || "oma_dev_local",
    provider: process.env.OPENMA_LLM_PROVIDER || "anthropic",
    model: process.env.OPENMA_LLM_MODEL || "MiniMax-M4",
    tenant: process.env.MABOX_TENANT || "default",
    pool: process.env.MABOX_POOL || "default",
    isolationClass: process.env.MABOX_ISOLATION_CLASS || "",
    maxSteps: 48,
    maxTokens: 16384,
    thinkingBudget: 6144,
    agentTimeoutSec: 600,
    verifierTimeoutSec: 300,
    buildTimeoutSec: 600,
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--tasks-root") opts.tasksRoot = argv[++i];
    else if (a === "--task") opts.tasks.push(argv[++i]);
    else if (a === "--tasks") opts.tasks.push(...argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--suite" && argv[i + 1] === "stratified") {
      i += 1;
      opts.tasks.push(...DEFAULT_STRATIFIED_SUITE);
    } else if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--mabox-url") opts.maboxUrl = argv[++i];
    else if (a === "--cf-url") opts.cfUrl = argv[++i];
    else if (a === "--cf-api-key") opts.cfApiKey = argv[++i];
    else if (a === "--provider") opts.provider = argv[++i];
    else if (a === "--model") opts.model = argv[++i];
    else if (a === "--tenant") opts.tenant = argv[++i];
    else if (a === "--pool") opts.pool = argv[++i];
    else if (a === "--isolation") opts.isolationClass = argv[++i];
    else if (a === "--max-steps") opts.maxSteps = Number(argv[++i]);
    else if (a === "--max-tokens") opts.maxTokens = Number(argv[++i]);
    else if (a === "--thinking-budget") opts.thinkingBudget = Number(argv[++i]);
    else if (a === "--agent-timeout-sec") opts.agentTimeoutSec = Number(argv[++i]);
    else if (a === "--verifier-timeout-sec") opts.verifierTimeoutSec = Number(argv[++i]);
    else if (a === "--build-timeout-sec") opts.buildTimeoutSec = Number(argv[++i]);
    else if (a === "--out") opts.out = argv[++i];
  }
  if (opts.tasks.length === 0) opts.tasks = ["music-harmony"];
  return opts;
}

function clampResources(cpus, memoryMb, storageMb) {
  // Fit cleanly within standard Cloud Run GCE Spot workers (c3-highcpu-4 / n4-highcpu-8)
  return {
    vcpuCount: Math.max(1, Math.min(4, Number(cpus || 2))),
    memoryMib: Math.max(512, Math.min(4096, Number(memoryMb || 2048))),
    diskSizeMib: Math.max(2048, Math.min(6144, Number(storageMb || 4096))),
  };
}

async function runSingleTb4Task({ mabox, opts, taskName }) {
  const taskDir = resolve(opts.tasksRoot, taskName);
  const task = loadHarborTask(taskDir);
  const t0 = performance.now();
  const { vcpuCount, memoryMib, diskSizeMib } = clampResources(task.cpus, task.memoryMb, task.storageMb);
  const isoSpec = opts.isolationClass
    ? { min_class: opts.isolationClass, preferred_class: opts.isolationClass }
    : undefined;

  console.error(`\n[${taskName}] Loading TB4 task (${task.id}, verifier=${task.verifierMode}, artifacts=${task.artifacts.length}, workdir=${task.workdir})`);

  let agentSandboxId = null;
  let verifierSandboxId = null;
  let sessionId = null;
  let agentId = null;
  let atif = null;
  let events = [];

  try {
    // 1. Build Agent Template from `environment/Dockerfile` (cached content-addressed on Mabox)
    const tBuildStart = performance.now();
    const envPlan = transpileDockerfileToMaboxTemplate(task.dockerfile, join(taskDir, "environment"), {
      taskId: `env-${taskName}`,
      prefix: "tb4",
      vcpuCount,
      memoryMib,
    });
    console.error(
      `[${taskName}] Building/checking Mabox agent template '${envPlan.templateId}' (base=${envPlan.baseImage}, steps=${envPlan.steps.length})...`,
    );
    await mabox.buildTemplate({
      templateId: envPlan.templateId,
      baseImage: envPlan.baseImage,
      steps: envPlan.steps,
      vcpuCount,
      memoryMib,
      diskSizeMib,
      pool: opts.pool,
      isolationClass: opts.isolationClass || undefined,
      buildNetworkAllowedHosts: envPlan.buildNetworkAllowedHosts,
      bakeSnapshot: true,
      timeoutMs: opts.buildTimeoutSec * 1000,
    });
    const envBuildMs = Math.round(performance.now() - tBuildStart);
    console.error(`[${taskName}] Agent template ready in ${envBuildMs}ms`);

    // 2. Spawn isolated Agent microVM on Mabox Production
    const sbAgent = await mabox.create({
      template: envPlan.templateId,
      vcpuCount,
      memoryMib,
      diskSizeMib,
      pool: opts.pool,
      isolation: isoSpec,
      network: { default_ingress: "Deny", default_egress: "Allow", rules: [] },
      ephemeral: true,
      hardTtlMs: (opts.agentTimeoutSec + 600) * 1000,
      leaseTtlMs: (opts.agentTimeoutSec + 300) * 1000,
      readyTimeoutMs: 240_000,
    });
    agentSandboxId = sbAgent.sandboxId;
    console.error(`[${taskName}] Agent microVM running: ${agentSandboxId}`);

    // 3. Execute Agent (on Cloudflare Workers `openma-v2-worker`) OR Oracle (`solution/solve.sh`)
    let agentOutcome = opts.mode === "oracle" ? "settled" : "running";
    let agentError = null;
    const tAgentStart = performance.now();

    if (opts.mode === "oracle") {
      if (!task.solutionFiles.some((f) => f.path === "solve.sh")) {
        throw new Error(`Task ${taskName} has no solution/solve.sh`);
      }
      for (const f of task.solutionFiles) {
        await mabox.writeFile(agentSandboxId, `/solution/${f.path}`, f.bytes, {
          createParents: true,
          mode: f.executable ? 0o755 : 0o644,
        });
      }
      const res = await mabox.exec(agentSandboxId, "bash /solution/solve.sh", {
        cwd: envPlan.workdir || task.workdir || "/app",
        env: task.env,
        timeoutMs: opts.agentTimeoutSec * 1000,
      });
      console.error(`[${taskName}] Oracle solve.sh exit=${res.exitCode}`);
      if (res.exitCode !== 0) {
        agentOutcome = "failed";
        agentError = `oracle exit=${res.exitCode}: ${(res.stderr || res.stdout).slice(-500)}`;
      }
    } else {
      const cfBase = opts.cfUrl.replace(/\/+$/, "");
      const headers = { "content-type": "application/json" };
      if (opts.cfApiKey) headers["x-api-key"] = opts.cfApiKey;

      const agtResp = await fetchWithRetry(`${cfBase}/v1/agents`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: `TB4 Agent (${taskName})`,
          provider: opts.provider,
          model: opts.model,
          system: [
            `You are an autonomous software/systems engineer solving Terminal-Bench 4.1 task '${taskName}'.`,
            `Working directory: ${envPlan.workdir || task.workdir || "/app"}.`,
            task.artifacts.length > 0
              ? `Your solution will be graded in a separate clean verifier container on these exact artifact paths: ${task.artifacts.join(", ")}. Make sure all required deliverables are saved there.`
              : "",
            "Use bash, read_file, write_file, and list_dir tools to inspect the workspace, implement a complete verified solution, run self-checks, and then reply concisely when finished.",
          ]
            .filter(Boolean)
            .join("\n"),
          spec: {
            shield_level: "Standard",
            max_tokens: opts.maxTokens,
            ...(opts.thinkingBudget >= 1024 ? { thinking_budget_tokens: opts.thinkingBudget } : {}),
          },
        }),
      });
      if (!agtResp.ok) {
        throw new Error(`CF POST /v1/agents failed (${agtResp.status}): ${await agtResp.text()}`);
      }
      const agt = await agtResp.json();
      agentId = agt.agent_id || agt.id;

      const sessResp = await fetchWithRetry(`${cfBase}/v1/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent_id: agentId,
          config: {
            shield_level: "Standard",
            max_steps: opts.maxSteps,
            max_session_steps: opts.maxSteps,
            max_cost_picodollars: 5_000_000_000_000,
            mabox_sandbox_id: agentSandboxId,
            mabox_tenant: opts.tenant,
            workdir: envPlan.workdir || task.workdir || "/app",
            harbor_task_id: task.id,
          },
        }),
      });
      if (!sessResp.ok) {
        throw new Error(`CF POST /v1/sessions failed (${sessResp.status}): ${await sessResp.text()}`);
      }
      const sess = await sessResp.json();
      sessionId = sess.session_id || sess.id;

      const msgResp = await fetchWithRetry(`${cfBase}/v1/sessions/${sessionId}/events`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          thread_id: "main",
          events: [{ type: "user.message", payload: { text: task.instruction } }],
        }),
      });
      if (!msgResp.ok) {
        throw new Error(`CF POST /events failed (${msgResp.status}): ${await msgResp.text()}`);
      }
      console.error(`[${taskName}] Dispatched to Cloudflare Workers session=${sessionId} (max_steps=${opts.maxSteps})`);

      const deadline = Date.now() + opts.agentTimeoutSec * 1000;
      let lastSeenCount = 0;
      let consecutivePollErrors = 0;
      while (Date.now() < deadline) {
        try {
          const evResp = await fetchWithRetry(
            `${cfBase}/v1/sessions/${sessionId}/events?thread_id=main&limit=500`,
            { headers },
            3,
          );
          consecutivePollErrors = 0;
          if (evResp.ok) {
            const page = await evResp.json();
            events = Array.isArray(page.data) ? page.data : [];
            if (events.length !== lastSeenCount) {
              const latest = events[events.length - 1];
              const turns = events.filter((e) => e.event_type === "session.status_running").length;
              const tools = events.filter((e) => e.event_type === "agent.tool_use").length;
              console.error(
                `[${taskName}]   CF progress: events=${events.length} turns=${turns} tools=${tools} latest=${latest?.event_type}${latest?.payload?.name ? `(${latest.payload.name})` : ""}`,
              );
              lastSeenCount = events.length;
            }
            if (events.some((e) => e.event_type === "session.status_idle")) {
              agentOutcome = "settled";
              break;
            }
            const termErr = events.find(
              (e) =>
                e.event_type === "session.status_terminated" ||
                (e.event_type === "session.error" && e.payload?.retry_status?.type === "terminal"),
            );
            if (termErr) {
              agentOutcome = "failed";
              agentError = termErr.payload?.message || termErr.event_type;
              break;
            }
          }
        } catch (pollErr) {
          consecutivePollErrors += 1;
          console.error(
            `[${taskName}]   CF poll transient error #${consecutivePollErrors}: ${pollErr?.message || pollErr}`,
          );
          if (consecutivePollErrors >= 10) {
            throw pollErr;
          }
        }
        await new Promise((r) => setTimeout(r, 2_000));
      }

      if (Date.now() >= deadline && agentOutcome !== "settled" && agentOutcome !== "failed") {
        agentOutcome = "timed_out";
        await fetchWithRetry(`${cfBase}/v1/sessions/${sessionId}/events`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            thread_id: "main",
            events: [{ type: "user.interrupt", payload: { reason: "tb4_agent_timeout" } }],
          }),
        }).catch(() => {});
      }

      try {
        const trResp = await fetchWithRetry(`${cfBase}/v1/sessions/${sessionId}/trajectory?format=atif`, {
          headers,
        });
        if (trResp.ok) {
          atif = await trResp.json();
        }
      } catch (trErr) {
        console.error(`[${taskName}]   ATIF trajectory fetch warning: ${trErr?.message || trErr}`);
      }
    }
    const agentElapsedMs = Math.round(performance.now() - tAgentStart);
    console.error(`[${taskName}] Agent phase finished: outcome=${agentOutcome} (${(agentElapsedMs / 1000).toFixed(1)}s)`);

    // 4. Extract artifacts from Agent microVM (TB4 separate-environment anti-reward-hacking!)
    let artifactsTarBytes = null;
    if (task.verifierMode === "separate" && task.verifierDockerfile) {
      const artifactPaths =
        task.artifacts.length > 0 ? task.artifacts : [envPlan.workdir || task.workdir || "/app"];
      const relPaths = artifactPaths
        .map((p) => String(p).replace(/^\/+/, "").replace(/\/+$/, ""))
        .filter(Boolean);
      const packCmd = [
        "rm -f /tmp/__oma_artifacts.tar",
        "EXISTING=''",
        ...relPaths.map(
          (rp) => `if [ -e /${shellQuote(rp).slice(1, -1)} ]; then EXISTING="$EXISTING ${rp}"; fi`,
        ),
        'if [ -n "$EXISTING" ]; then tar -cf /tmp/__oma_artifacts.tar -C / $EXISTING; else tar -cf /tmp/__oma_artifacts.tar --files-from /dev/null; fi',
        "ls -l /tmp/__oma_artifacts.tar",
      ].join(" && ");
      const packRes = await mabox.exec(agentSandboxId, packCmd, { timeoutMs: 60_000 });
      if (packRes.exitCode !== 0) {
        throw new Error(`Artifact tar pack failed: ${packRes.stderr || packRes.stdout}`);
      }
      artifactsTarBytes = await mabox.readFileBytes(agentSandboxId, "/tmp/__oma_artifacts.tar");
      console.error(`[${taskName}] Extracted artifacts tar (${artifactsTarBytes.byteLength} bytes)`);

      // Destroy Agent microVM BEFORE booting separate Verifier microVM (`INV-S23`)
      await mabox.destroy(agentSandboxId);
      agentSandboxId = null;

      // 5. Build & boot separate clean Verifier microVM (`tests/Dockerfile`)
      const tVerBuildStart = performance.now();
      const verPlan = transpileDockerfileToMaboxTemplate(
        task.verifierDockerfile,
        join(taskDir, "tests"),
        {
          taskId: `ver-${taskName}`,
          prefix: "tb4",
          vcpuCount,
          memoryMib,
        },
      );
      console.error(
        `[${taskName}] Building/checking Mabox verifier template '${verPlan.templateId}' (base=${verPlan.baseImage}, steps=${verPlan.steps.length})...`,
      );
      await mabox.buildTemplate({
        templateId: verPlan.templateId,
        baseImage: verPlan.baseImage,
        steps: verPlan.steps,
        vcpuCount,
        memoryMib,
        diskSizeMib,
        pool: opts.pool,
        isolationClass: opts.isolationClass || undefined,
        buildNetworkAllowedHosts: verPlan.buildNetworkAllowedHosts,
        bakeSnapshot: true,
        timeoutMs: opts.buildTimeoutSec * 1000,
      });
      console.error(
        `[${taskName}] Verifier template ready in ${Math.round(performance.now() - tVerBuildStart)}ms`,
      );

      const sbVer = await mabox.create({
        template: verPlan.templateId,
        vcpuCount,
        memoryMib,
        diskSizeMib,
        pool: opts.pool,
        isolation: isoSpec,
        network: { default_ingress: "Deny", default_egress: "Allow", rules: [] },
        ephemeral: true,
        hardTtlMs: (opts.verifierTimeoutSec + 300) * 1000,
        leaseTtlMs: (opts.verifierTimeoutSec + 180) * 1000,
        readyTimeoutMs: 240_000,
      });
      verifierSandboxId = sbVer.sandboxId;

      // Ensure `/tests` has executable test.sh & unpack extracted agent artifacts into `/`
      await mabox.writeFile(verifierSandboxId, "/tmp/__oma_artifacts.tar", artifactsTarBytes, {
        createParents: true,
      });
      const unpack = await mabox.exec(
        verifierSandboxId,
        "tar -xf /tmp/__oma_artifacts.tar -C / && rm -f /tmp/__oma_artifacts.tar && chmod +x /tests/test.sh",
        { timeoutMs: 60_000 },
      );
      if (unpack.exitCode !== 0) {
        throw new Error(`Artifact unpack in verifier VM failed: ${unpack.stderr || unpack.stdout}`);
      }
    } else {
      // Same-container verifier fallback (upload tests/ AFTER agent ends, INV-S23)
      verifierSandboxId = agentSandboxId;
      agentSandboxId = null;
      for (const f of task.testFiles) {
        await mabox.writeFile(verifierSandboxId, `/tests/${f.path}`, f.bytes, {
          createParents: true,
          mode: f.executable ? 0o755 : 0o644,
        });
      }
    }

    // 6. Execute `/tests/test.sh` and read `/logs/verifier/reward.{json,txt}`
    const verRes = await mabox.exec(
      verifierSandboxId,
      "mkdir -p /logs/verifier && bash /tests/test.sh",
      { timeoutMs: opts.verifierTimeoutSec * 1000 },
    );
    let rewardKind = null;
    let rewards = null;
    let verifierError = null;
    for (const [kind, fname] of [
      ["json", "reward.json"],
      ["text", "reward.txt"],
    ]) {
      const check = await mabox.exec(
        verifierSandboxId,
        `if [ -f /logs/verifier/${fname} ]; then cat /logs/verifier/${fname}; else echo __MISSING__; fi`,
        { timeoutMs: 15_000 },
      );
      const raw = check.stdout.trim();
      if (raw && raw !== "__MISSING__") {
        rewardKind = kind;
        rewards = parseHarborRewards(kind, raw);
        break;
      }
    }
    if (!rewards) {
      verifierError = `Verifier did not write /logs/verifier/reward.{json,txt} (exit=${verRes.exitCode})`;
    }

    const seenTurns = new Set();
    const usageTotals = events.reduce(
      (acc, ev) => {
        const u = ev?.payload?.usage;
        if (u && (ev.event_type === "agent.message" || ev.event_type === "agent.tool_use")) {
          const tid = ev.payload?.turn_id || ev.event_id;
          if (seenTurns.has(tid)) return acc;
          seenTurns.add(tid);
          acc.input_tokens += Number(u.input_tokens || 0);
          acc.output_tokens += Number(u.output_tokens || 0);
          acc.cost_picodollars += Number(u.cost_picodollars || 0);
        }
        return acc;
      },
      { input_tokens: 0, output_tokens: 0, cost_picodollars: 0 },
    );
    const turns = events.filter((e) => e.event_type === "session.status_running").length;
    const toolCalls = events.filter((e) => e.event_type === "agent.tool_use").length;
    const primaryReward = rewards ? Number(rewards.reward ?? Object.values(rewards)[0] ?? 0) : 0;

    return {
      task_name: taskName,
      task_id: task.id,
      task_digest: task.digest,
      mode: opts.mode,
      ok: !verifierError,
      reward: primaryReward,
      rewards,
      reward_source: rewardKind,
      agent_outcome: agentOutcome,
      agent_error: agentError,
      verifier_exit_code: verRes.exitCode,
      verifier_error: verifierError,
      verifier_output_tail: `${verRes.stdout}\n${verRes.stderr}`.trim().slice(-2000),
      session_id: sessionId,
      agent_id: agentId,
      turns,
      tool_calls: toolCalls,
      usage: {
        ...usageTotals,
        cost_usd: Number((usageTotals.cost_picodollars / 1e12).toFixed(6)),
      },
      trajectory_schema_version: atif?.schema_version ?? null,
      env_build_ms: envBuildMs,
      agent_elapsed_ms: agentElapsedMs,
      total_elapsed_ms: Math.round(performance.now() - t0),
    };
  } catch (err) {
    return {
      task_name: taskName,
      task_id: task.id,
      mode: opts.mode,
      ok: false,
      reward: 0,
      rewards: null,
      error: String(err?.message || err),
      session_id: sessionId,
      total_elapsed_ms: Math.round(performance.now() - t0),
    };
  } finally {
    if (agentSandboxId) await mabox.destroy(agentSandboxId).catch(() => {});
    if (verifierSandboxId) await mabox.destroy(verifierSandboxId).catch(() => {});
  }
}

async function main() {
  loadBenchEnvIfPresent();
  const opts = parseArgs(process.argv.slice(2));
  const maboxToken = resolveMaboxToken();
  const mabox = new MaboxHttpClient({
    baseUrl: opts.maboxUrl,
    apiKey: maboxToken,
    tenant: opts.tenant,
    pool: opts.pool,
  });

  const ver = await mabox.version();
  console.error(
    `Connected to Mabox Production ${opts.maboxUrl} (release=${ver.release_id}, schema=${ver.schema_version})`,
  );
  if (opts.mode === "agent") {
    const cfHealth = await fetch(`${opts.cfUrl.replace(/\/+$/, "")}/healthz`).then((r) => r.json());
    console.error(
      `Connected to Cloudflare Workers ${opts.cfUrl} (runtime=${cfHealth.runtime}, mabox_bound=${cfHealth.bindings?.mabox}, model=${opts.model})`,
    );
    if (!cfHealth.bindings?.mabox) {
      throw new Error(
        `Cloudflare Worker ${opts.cfUrl} does not have OPENMA_MABOX_ENDPOINT configured! Set secrets and redeploy first.`,
      );
    }
  }

  const results = [];
  for (const taskName of opts.tasks) {
    const r = await runSingleTb4Task({ mabox, opts, taskName });
    results.push(r);
    console.error(
      `[${taskName}] RESULT: reward=${r.reward} ok=${r.ok} turns=${r.turns ?? 0} tools=${r.tool_calls ?? 0} cost=$${r.usage?.cost_usd ?? 0} elapsed=${((r.total_elapsed_ms || 0) / 1000).toFixed(1)}s${r.error ? ` ERR=${r.error}` : ""}`,
    );
  }

  const meanReward =
    results.length > 0
      ? Number((results.reduce((s, r) => s + Number(r.reward || 0), 0) / results.length).toFixed(4))
      : 0;
  const passed = results.filter((r) => Number(r.reward || 0) >= 1).length;
  const totalCostUsd = Number(
    results.reduce((s, r) => s + Number(r.usage?.cost_usd || 0), 0).toFixed(6),
  );

  const report = {
    schema: "openma-tb4-mabox-cf/1",
    benchmark: "terminal-bench@v4.1.0",
    mode: opts.mode,
    control_plane: opts.cfUrl,
    sandbox_plane: opts.maboxUrl,
    provider: opts.provider,
    model: opts.model,
    summary: {
      tasks_total: results.length,
      tasks_passed: passed,
      mean_reward: meanReward,
      total_cost_usd: totalCostUsd,
    },
    results,
  };

  if (opts.out) {
    writeFileSync(opts.out, JSON.stringify(report, null, 2), "utf8");
    console.error(`Wrote TB4 report to ${opts.out}`);
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error("TB4 runner failed:", err);
  process.exit(1);
});
