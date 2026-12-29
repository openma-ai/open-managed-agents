#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Harbor Benchmark Evaluation End-to-End Test Suite.
 *
 * Verifies:
 *   1. ILVM `harbor_eval_trial_v1` anti-cheat isolation (`INV-S23`), timeout -> interrupt -> still grade,
 *      and zero-sandbox-leak release on every failure path.
 *   2. Real Harbor `oracle` mode on BOTH fixtures (`fix-calc-bug`, `log-analyzer`) against LIVE
 *      native Rust `openma-host --role env-bond` (`reward === 1.0`).
 *   3. Real Harbor `agent` mode end-to-end against LIVE Rust `openma-host --role all` +
 *      `HarborTrialSandboxProxy` + local Anthropic SSE server:
 *      - Agent reads `calc.sh`, verifies `.harbor_tests` does NOT exist yet (runtime anti-cheat!),
 *        fixes `calc.sh`, runs `sh calc.sh 6 7 > answer.txt`, settles idle
 *      - Harbor uploads `tests/test.sh` ONLY AFTER agent settles, grades `reward === 1.0`,
 *        exports official `ATIF-v1.6` trajectory from `GET /v1/sessions/:id/trajectory?format=atif`,
 *        persists `eval_run` bond, and tombstones sandbox.
 *   4. Real LIVE Docker (`DockerSandboxAdapter`, `alpine:3.20`, `--network none`) running BOTH
 *      Harbor `oracle` AND Harbor `agent` modes (enforced in CI with `--require-docker`).
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DockerSandboxAdapter,
  InMemorySandboxAdapter,
  startNodeEnvBondServer,
} from "../../env-bond-ts/src/index.mjs";
import {
  HarborEvalTrialFsm,
  HarborTrialSandboxProxy,
  loadHarborTask,
  runHarborTrial,
} from "../src/index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");
const FIXTURE_CALC = resolve(__dirname, "../fixtures/fix-calc-bug");
const FIXTURE_LOGS = resolve(__dirname, "../fixtures/log-analyzer");
const REQUIRE_DOCKER = process.argv.includes("--require-docker");

function getFreePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => res(addr.port));
    });
  });
}

async function waitForHttpOk(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function resolveOpenmaHostBinary() {
  let targetDir = join(REPO_ROOT, "target");
  try {
    const meta = JSON.parse(
      execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }),
    );
    if (meta.target_directory) targetDir = meta.target_directory;
  } catch {
    // ignore
  }
  for (const profile of ["release", "debug"]) {
    const p = join(targetDir, profile, "openma-host");
    if (existsSync(p)) return p;
  }
  return null;
}

function anthropicSseResponse(blocks, stopReason = "end_turn") {
  const frames = [];
  frames.push(
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: `msg_harbor_${Date.now()}`,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [],
        usage: { input_tokens: 42, output_tokens: 1 },
      },
    })}\n\n`,
  );
  blocks.forEach((b, idx) => {
    if (b.type === "tool_use") {
      frames.push(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: idx,
          content_block: { type: "tool_use", id: b.id, name: b.name, input: {} },
        })}\n\n`,
      );
      frames.push(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: idx,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) },
        })}\n\n`,
      );
      frames.push(
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`,
      );
    } else {
      frames.push(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: idx,
          content_block: { type: "text", text: "" },
        })}\n\n`,
      );
      frames.push(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: idx,
          delta: { type: "text_delta", text: b.text },
        })}\n\n`,
      );
      frames.push(
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`,
      );
    }
  });
  frames.push(
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: stopReason },
      usage: { output_tokens: 28 },
    })}\n\n`,
  );
  frames.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
  return frames.join("");
}

/**
 * Local Anthropic-compatible mock LLM server that solves `fix-calc-bug` over 3 real multi-turn
 * tool calls (`read_file` -> `write_file` + `bash` -> final `text`), AND asserts runtime
 * anti-cheat (`.harbor_tests` is NOT present during agent execution!).
 */
async function startCalcSolverAnthropicMock() {
  let turn = 0;
  let observedBuggyCalc = false;
  let observedTestsAbsent = false;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      turn += 1;
      if (turn === 1) {
        // Turn 1: Inspect buggy calc.sh AND check `.harbor_tests` does NOT exist yet!
        const sse = anthropicSseResponse(
          [
            {
              type: "tool_use",
              id: "call_harbor_1",
              name: "read_file",
              input: { path: "calc.sh" },
            },
            {
              type: "tool_use",
              id: "call_harbor_2",
              name: "bash",
              input: { command: "if [ -d .harbor_tests ]; then echo LEAKED; else echo ISOLATED_OK; fi" },
            },
          ],
          "tool_use",
        );
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse);
        return;
      }
      if (turn === 2) {
        if (raw.includes("Buggy: adds instead of multiplying")) observedBuggyCalc = true;
        if (raw.includes("ISOLATED_OK")) observedTestsAbsent = true;
        // Turn 2: Fix calc.sh and generate answer.txt inside the real sandbox!
        const sse = anthropicSseResponse(
          [
            {
              type: "tool_use",
              id: "call_harbor_3",
              name: "write_file",
              input: {
                path: "calc.sh",
                content: "#!/bin/sh\necho $(($1 * $2))\n",
              },
            },
            {
              type: "tool_use",
              id: "call_harbor_4",
              name: "bash",
              input: { command: "chmod +x calc.sh && sh calc.sh 6 7 > answer.txt" },
            },
          ],
          "tool_use",
        );
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse);
        return;
      }
      // Turn 3: Settle idle
      const sse = anthropicSseResponse(
        [{ type: "text", text: "Fixed calc.sh multiplication bug and wrote 42 to answer.txt." }],
        "end_turn",
      );
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    stats: () => ({ turn, observedBuggyCalc, observedTestsAbsent }),
    close: () => new Promise((r) => server.close(r)),
  };
}

function testIlvmHarborFsmInvariants() {
  // 1. Anti-cheat: cannot start uploading tests before execution finishes
  let m = HarborEvalTrialFsm.initialMachine();
  let r = HarborEvalTrialFsm.tryStep(m, { kind: "StartProvisionAgent" });
  assert.equal(r.ok, true);
  m = HarborEvalTrialFsm.tryStep(r.machine, {
    kind: "Resume",
    outcome: { kind: "ProvisionTrialSandboxOk", value: { id: "sb1" } },
  }).machine;
  const illegalUpload = HarborEvalTrialFsm.tryStep(m, { kind: "StartUploadTests" });
  assert.equal(illegalUpload.ok, false, "ILVM MUST reject uploading tests before agent finishes!");
  assert.equal(illegalUpload.code, "PRECONDITION_FAILED");

  // 2. Agent timeout -> Interrupt -> STILL uploads tests -> verifies -> exports ATIF -> releases sandbox
  m = HarborEvalTrialFsm.tryStep(m, { kind: "StartExecuteAgent" }).machine;
  m = HarborEvalTrialFsm.tryStep(m, {
    kind: "Resume",
    outcome: { kind: "StartAndWaitAgentOk", value: "TimedOut" },
  }).machine;
  assert.equal(m.state.phase, "NeedsInterrupt");
  assert.equal(m.state.agent_timed_out, true);
  assert.equal(m.state.tests_uploaded, false);

  m = HarborEvalTrialFsm.tryStep(m, { kind: "StartInterruptTimedOutAgent" }).machine;
  m = HarborEvalTrialFsm.tryStep(m, {
    kind: "Resume",
    outcome: { kind: "InterruptAgentSessionOk", value: true },
  }).machine;
  assert.equal(m.state.phase, "ReadyForTests");

  m = HarborEvalTrialFsm.tryStep(m, { kind: "StartUploadTests" }).machine;
  m = HarborEvalTrialFsm.tryStep(m, {
    kind: "Resume",
    outcome: { kind: "UploadVerifierTestsOk", value: true },
  }).machine;
  m = HarborEvalTrialFsm.tryStep(m, { kind: "StartVerifyTrial" }).machine;
  m = HarborEvalTrialFsm.tryStep(m, {
    kind: "Resume",
    outcome: { kind: "RunVerifierTestsOk", value: { rewards: { reward: 0.5 } } },
  }).machine;
  m = HarborEvalTrialFsm.tryStep(m, { kind: "StartExportTrajectory" }).machine;
  m = HarborEvalTrialFsm.tryStep(m, {
    kind: "Resume",
    outcome: { kind: "ExportAtifTrajectoryOk", value: { schema_version: "ATIF-v1.6" } },
  }).machine;
  m = HarborEvalTrialFsm.tryStep(m, { kind: "StartReleaseSandbox" }).machine;
  m = HarborEvalTrialFsm.tryStep(m, {
    kind: "Resume",
    outcome: { kind: "ReleaseTrialSandboxOk", value: true },
  }).machine;
  assert.equal(m.state.phase, "Completed");
  assert.equal(m.state.sandbox, "Released");
  assert.equal(HarborEvalTrialFsm.checkInvariants(m.state), null);

  // 3. Task loader determinism
  const t1 = loadHarborTask(FIXTURE_CALC);
  const t2 = loadHarborTask(FIXTURE_CALC);
  assert.equal(t1.digest, t2.digest);
  assert.equal(t1.id, "fix-calc-bug");
  assert.equal(t1.dockerImage, "alpine:3.20");
}

async function testNativeRustEnvBondOracle(hostBin) {
  const workdir = mkdtempSync(join(tmpdir(), "openma-harbor-rust-oracle-"));
  const port = await getFreePort();
  const proc = spawn(
    hostBin,
    ["--role", "env-bond", "--bind", `127.0.0.1:${port}`, "--workdir", workdir],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  const envUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHttpOk(`${envUrl}/healthz`, 15_000);
    const calcRes = await runHarborTrial({
      taskDir: FIXTURE_CALC,
      mode: "oracle",
      envBondUrl: envUrl,
    });
    assert.equal(calcRes.ok, true, `fix-calc-bug oracle failed: ${calcRes.error}`);
    assert.equal(calcRes.sandbox_lifecycle, "Released");
    assert.equal(calcRes.rewards.reward, 1.0);

    const logRes = await runHarborTrial({
      taskDir: FIXTURE_LOGS,
      mode: "oracle",
      envBondUrl: envUrl,
    });
    assert.equal(logRes.ok, true, `log-analyzer oracle failed: ${logRes.error}`);
    assert.equal(logRes.sandbox_lifecycle, "Released");
    assert.equal(logRes.rewards.reward, 1.0);
    return { calcMs: calcRes.elapsed_ms, logMs: logRes.elapsed_ms };
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => proc.once("exit", r)),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    }
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function testLiveHostAgentHarborTrial({ hostBin, adapter, label, dockerImage = null }) {
  const workdir = mkdtempSync(join(tmpdir(), `openma-harbor-agent-${label}-`));
  const proxy = new HarborTrialSandboxProxy(adapter);
  const envSrv = await startNodeEnvBondServer({ adapter: proxy });
  const mockLlm = await startCalcSolverAnthropicMock();
  const hostPort = await getFreePort();
  const dbPath = join(workdir, "harbor.sqlite");
  let hostStderr = "";

  const hostProc = spawn(
    hostBin,
    [
      "--role",
      "all",
      "--bind",
      `127.0.0.1:${hostPort}`,
      "--db",
      `sqlite://${dbPath}`,
      "--workdir",
      workdir,
      "--env-bond-url",
      envSrv.url,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        OPENMA_API_KEY: "oma_harbor_key",
        ANTHROPIC_API_KEY: "sk-ant-harbor-test",
        ANTHROPIC_BASE_URL: mockLlm.url,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  hostProc.stderr.on("data", (d) => {
    hostStderr += String(d);
  });

  const hostUrl = `http://127.0.0.1:${hostPort}`;
  try {
    await waitForHttpOk(`${hostUrl}/healthz`, 20_000);
    const res = await runHarborTrial({
      taskDir: FIXTURE_CALC,
      mode: "agent",
      envBondUrl: envSrv.url,
      sandboxProxy: proxy,
      hostUrl,
      apiKey: "oma_harbor_key",
      agentProvider: "anthropic",
      agentModel: "claude-sonnet-4-6",
      dockerImage,
      persistEvalRun: true,
    });
    assert.equal(res.ok, true, `Harbor agent (${label}) failed: ${res.error}\nstderr: ${hostStderr}`);
    assert.equal(res.sandbox_lifecycle, "Released");
    assert.equal(res.tests_uploaded, true);
    assert.equal(res.rewards.reward, 1.0);
    assert.equal(res.trajectory_schema_version, "ATIF-v1.6");
    assert.ok(Array.isArray(res.trajectory?.steps) && res.trajectory.steps.length >= 2);

    const llmStats = mockLlm.stats();
    assert.equal(llmStats.observedBuggyCalc, true, "Agent must have read real calc.sh from sandbox");
    assert.equal(
      llmStats.observedTestsAbsent,
      true,
      "INV-S23 anti-cheat: .harbor_tests MUST NOT exist during agent turn!",
    );

    // Verify persisted `eval_run` bond in v2 control plane (`GET /v1/bonds`)
    const bonds = await fetch(`${hostUrl}/v1/bonds`, {
      headers: { "x-api-key": "oma_harbor_key" },
    }).then((r) => r.json());
    const found = (bonds.data || []).find((b) => b.bond_id === res.trial_id && b.kind === "eval_run");
    assert.ok(found, "Persisted Harbor eval_run bond must be queryable via GET /v1/bonds");
    assert.equal(found.config.rewards.reward, 1.0);
    return res;
  } finally {
    if (hostProc.exitCode === null) {
      hostProc.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => hostProc.once("exit", r)),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    }
    await mockLlm.close();
    await envSrv.close();
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function testLiveDockerHarbor(hostBin) {
  let serverVersion = "";
  try {
    serverVersion = execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3000,
    }).trim();
    execFileSync("docker", ["image", "inspect", "alpine:3.20"], { stdio: "ignore", timeout: 5000 });
  } catch (err) {
    if (REQUIRE_DOCKER) {
      throw new Error(`--require-docker set but Docker/alpine:3.20 unavailable: ${err.message}`);
    }
    return { skipped: true, reason: err.message.split("\n")[0] };
  }

  // 1. Live Docker Oracle mode
  const dockerOracleSrv = await startNodeEnvBondServer({
    adapter: new DockerSandboxAdapter({ defaultImage: "alpine:3.20" }),
  });
  let oracleRes;
  try {
    oracleRes = await runHarborTrial({
      taskDir: FIXTURE_CALC,
      mode: "oracle",
      envBondUrl: dockerOracleSrv.url,
      dockerImage: "alpine:3.20",
      networkPolicy: { type: "offline" },
    });
    assert.equal(oracleRes.ok, true, `Docker oracle failed: ${oracleRes.error}`);
    assert.equal(oracleRes.rewards.reward, 1.0);
    assert.equal(oracleRes.sandbox_lifecycle, "Released");
  } finally {
    await dockerOracleSrv.close();
  }

  // 2. Live Docker Agent mode (REAL Rust openma-host -> REAL Docker alpine:3.20 -> tests/test.sh -> ATIF-v1.6!)
  const agentRes = await testLiveHostAgentHarborTrial({
    hostBin,
    adapter: new DockerSandboxAdapter({ defaultImage: "alpine:3.20" }),
    label: "docker",
    dockerImage: "alpine:3.20",
  });

  return {
    skipped: false,
    dockerVersion: serverVersion,
    oracleMs: oracleRes.elapsed_ms,
    agentMs: agentRes.elapsed_ms,
    atif: agentRes.trajectory_schema_version,
  };
}

async function main() {
  testIlvmHarborFsmInvariants();

  const hostBin = resolveOpenmaHostBinary();
  assert.ok(hostBin, "openma-host binary must be built (`cargo build -p openma-host`)");

  const rustOracle = await testNativeRustEnvBondOracle(hostBin);

  // Local host agent mode backed by InMemorySandboxAdapter (using real `/bin/sh` via local Rust env-bond or in-mem)
  // Wait: InMemorySandboxAdapter simulates exec without executing sh, so we back local agent test with
  // a real child-process sh directory adapter OR native Rust `--role env-bond`!
  // Let's use a minimal real tempdir sh adapter here for macOS/no-Docker live execution:
  const localShRoot = mkdtempSync(join(tmpdir(), "openma-harbor-localsh-"));
  let localAgentRes;
  try {
    const { mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
    const dirs = new Map();
    const localShAdapter = {
      providerName: "local-sh",
      capabilities: { sandboxNativeBake: false, buildkit: false, nativeSnapshot: false },
      sandboxNativeAvailable: false,
      buildkitAvailable: false,
      async createInstance({ instanceId }) {
        const d = join(localShRoot, instanceId);
        mkdirSync(d, { recursive: true });
        dirs.set(instanceId, d);
        return { metadata: { dir: d } };
      },
      async execCommand(instanceId, command, timeoutMs) {
        const cwd = dirs.get(instanceId);
        try {
          const stdout = execFileSync("sh", ["-c", command], {
            cwd,
            encoding: "utf8",
            timeout: timeoutMs,
            stdio: ["ignore", "pipe", "pipe"],
          });
          return { exitCode: 0, stdout, stderr: "", timedOut: false };
        } catch (e) {
          return {
            exitCode: Number(e.status ?? 1),
            stdout: String(e.stdout ?? ""),
            stderr: String(e.stderr ?? ""),
            timedOut: Boolean(e.killed),
          };
        }
      },
      async readFile(instanceId, rel) {
        return readFileSync(join(dirs.get(instanceId), rel), "utf8");
      },
      async writeFile(instanceId, rel, content) {
        const target = join(dirs.get(instanceId), rel);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content, "utf8");
        return { bytesWritten: Buffer.byteLength(content, "utf8") };
      },
      async snapshot(instanceId) {
        return { snapshotId: `snap_${instanceId}` };
      },
      async destroy(instanceId) {
        const d = dirs.get(instanceId);
        if (d) rmSync(d, { recursive: true, force: true });
        dirs.delete(instanceId);
      },
    };
    localAgentRes = await testLiveHostAgentHarborTrial({
      hostBin,
      adapter: localShAdapter,
      label: "localsh",
    });
  } finally {
    rmSync(localShRoot, { recursive: true, force: true });
  }

  const dockerRes = await testLiveDockerHarbor(hostBin);
  console.log(
    `OK ILVM Harbor E2E verified | fsm_invariants=ok | rust_env_bond_oracle=[calc:${rustOracle.calcMs}ms,logs:${rustOracle.logMs}ms] | live_host_agent=[reward=1.0,atif=${localAgentRes.trajectory_schema_version},${localAgentRes.elapsed_ms}ms,anti_cheat=ok] | docker=${dockerRes.skipped ? `SKIPPED(${dockerRes.reason})` : `LIVE(${dockerRes.dockerVersion},oracle=${dockerRes.oracleMs}ms,agent=${dockerRes.agentMs}ms,reward=1.0,${dockerRes.atif})`}`,
  );
}

main().catch((err) => {
  console.error("HARBOR E2E FAILED:", err);
  process.exit(1);
});
