/**
 * Open Managed Agents v2 — ILVM-Verified Harbor Evaluation Runner (`bonds/harbor/src/runner.mjs`).
 *
 * Strictly driven by the Z3-proved ILVM `harbor_eval_trial_v1` FSM
 * (`spec/protocols/bonds/harbor_eval_trial.ilvm`, `OnViolation = "FailFast"`):
 *   - `INV-S23` Zero Sandbox Leak: every terminal outcome releases its sandbox/container
 *   - `INV-S23` Anti-Cheat Test Isolation: `tests/` is NEVER uploaded until AFTER Oracle or Agent settles/interrupts
 *   - Harbor Timeout Grading: timed-out agents are interrupted and STILL graded via `tests/test.sh`
 *   - Full v2 Control Plane integration: real Agent + Session + Multi-Turn Tool Use + `ATIF-v1.6` trajectory export
 */

import { driveAsync, initialMachine } from "./generated/harbor-eval-trial-fsm.mjs";
import { loadHarborTask, parseHarborRewards } from "./task.mjs";

const EXIT_MARKER = "__OPENMA_HARBOR_EXIT__:";

function shellQuote(val) {
  return `'${String(val).replaceAll("'", `'\\''`)}'`;
}

function normalizeEnvBondOpUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("envBondUrl is required");
  return trimmed.endsWith("/v1/env-bond") ? trimmed : `${trimmed}/v1/env-bond`;
}

async function postEnvBondOp(opUrl, body, fetchImpl = globalThis.fetch) {
  const resp = await fetchImpl(opUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { status: "rejected", code: "BAD_JSON", message: text.slice(0, 256) };
  }
  return { httpStatus: resp.status, body: parsed };
}

/**
 * Wraps any v2 Environment Bond `SandboxAdapter` (e.g., `DockerSandboxAdapter`, `InMemorySandboxAdapter`)
 * so that during a Harbor `agent` mode trial:
 *  - Harbor provisions and owns the real sandbox container/workspace for the entire trial
 *  - When `openma-host`'s `EpisodeController` provisions/claims for the trial's `session_id`,
 *    it transparently attaches to the EXACT same trial container
 *  - When `EpisodeController` releases/tombstones at turn end, the proxy detaches the agent
 *    lease while keeping the trial container alive for Harbor's post-agent `tests/test.sh` grading
 *  - Harbor's ILVM `release_sandbox` calls `destroyTrialContainer()` for guaranteed cleanup (`INV-S23`)
 */
export class HarborTrialSandboxProxy {
  constructor(innerAdapter) {
    this.inner = innerAdapter;
    this.providerName = `harbor-proxy(${innerAdapter.providerName || "sandbox"})`;
    this.capabilities = innerAdapter.capabilities || {
      sandboxNativeBake: false,
      buildkit: false,
      nativeSnapshot: true,
    };
    this.sandboxNativeAvailable = Boolean(innerAdapter.sandboxNativeAvailable);
    this.buildkitAvailable = Boolean(innerAdapter.buildkitAvailable);
    /** @type {{ trialInstanceId: string, aliases: Set<string> } | null} */
    this.binding = null;
  }

  bindActiveTrial(trialInstanceId) {
    this.binding = { trialInstanceId, aliases: new Set() };
  }

  clearActiveTrial() {
    this.binding = null;
  }

  #resolveTargetId(instanceId) {
    if (this.binding && this.binding.aliases.has(instanceId)) {
      return this.binding.trialInstanceId;
    }
    return instanceId;
  }

  async buildLayer(args) {
    if (typeof this.inner.buildLayer === "function") return this.inner.buildLayer(args);
    throw new Error("inner adapter does not support buildLayer");
  }

  async createInstance(opts) {
    if (this.binding && opts.instanceId !== this.binding.trialInstanceId) {
      // Attach openma-host's agent session onto the Harbor trial's active sandbox container!
      this.binding.aliases.add(opts.instanceId);
      return {
        metadata: {
          provider: this.providerName,
          attachedToHarborTrial: this.binding.trialInstanceId,
        },
      };
    }
    return this.inner.createInstance(opts);
  }

  async execCommand(instanceId, command, timeoutMs) {
    return this.inner.execCommand(this.#resolveTargetId(instanceId), command, timeoutMs);
  }

  async readFile(instanceId, path) {
    return this.inner.readFile(this.#resolveTargetId(instanceId), path);
  }

  async writeFile(instanceId, path, contentUtf8) {
    return this.inner.writeFile(this.#resolveTargetId(instanceId), path, contentUtf8);
  }

  async snapshot(instanceId) {
    return this.inner.snapshot(this.#resolveTargetId(instanceId));
  }

  async destroy(instanceId) {
    if (this.binding && this.binding.aliases.has(instanceId)) {
      // Agent turn ended: detach alias only; Harbor ILVM `release_sandbox` owns final container destroy!
      this.binding.aliases.delete(instanceId);
      return;
    }
    return this.inner.destroy(instanceId);
  }
}

/**
 * Low-level Harbor sandbox helper talking to any v2 Environment Bond endpoint (`POST /v1/env-bond`).
 */
class EnvBondTrialClient {
  constructor({ opUrl, instanceId, epoch, fetchImpl }) {
    this.opUrl = opUrl;
    this.instanceId = instanceId;
    this.epoch = epoch;
    this.fetchImpl = fetchImpl;
  }

  async exec(command, timeoutMs = 60_000) {
    const res = await postEnvBondOp(
      this.opUrl,
      {
        op: "exec_command",
        instance_id: this.instanceId,
        lease_epoch: this.epoch,
        command,
        timeout_ms: timeoutMs,
      },
      this.fetchImpl,
    );
    if (res.body?.status !== "ok") {
      throw new Error(`env-bond exec_command failed: ${JSON.stringify(res.body)}`);
    }
    const p = res.body.payload || {};
    return {
      exitCode: Number(p.exit_code ?? 0),
      stdout: String(p.stdout ?? ""),
      stderr: String(p.stderr ?? ""),
    };
  }

  async writeRelFile(relPath, bytes) {
    const res = await postEnvBondOp(
      this.opUrl,
      {
        op: "write_file",
        instance_id: this.instanceId,
        lease_epoch: this.epoch,
        path: relPath,
        content_base64: Buffer.from(bytes).toString("base64"),
      },
      this.fetchImpl,
    );
    if (res.body?.status !== "ok") {
      throw new Error(`env-bond write_file '${relPath}' failed: ${JSON.stringify(res.body)}`);
    }
  }

  async uploadDirFiles(targetSubdir, files) {
    const execPaths = [];
    for (const f of files) {
      const dest = targetSubdir ? `${targetSubdir}/${f.path}` : f.path;
      await this.writeRelFile(dest, f.bytes);
      if (f.executable) execPaths.push(dest);
    }
    if (execPaths.length > 0) {
      const chmodCmd = `chmod +x ${execPaths.map(shellQuote).join(" ")}`;
      const ch = await this.exec(chmodCmd, 10_000);
      if (ch.exitCode !== 0) {
        throw new Error(`chmod +x failed: ${ch.stderr || ch.stdout}`);
      }
    }
  }

  async runShellScript(scriptPath, { envVars = {}, timeoutMs = 60_000 } = {}) {
    const exports = Object.entries(envVars)
      .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      .map(([k, v]) => `export ${k}=${shellQuote(v)}; `)
      .join("");
    const cmd = `${exports}sh ${shellQuote(scriptPath)}; EC=$?; echo; echo ${EXIT_MARKER}$EC`;
    const res = await this.exec(cmd, timeoutMs);
    const combined = `${res.stdout}${res.stderr ? `\n${res.stderr}` : ""}`;
    const idx = combined.lastIndexOf(EXIT_MARKER);
    if (idx < 0) {
      return { exitCode: res.exitCode || 1, output: combined.slice(-4000) };
    }
    const exitCode = Number.parseInt(combined.slice(idx + EXIT_MARKER.length).trim(), 10);
    return {
      exitCode: Number.isFinite(exitCode) ? exitCode : 1,
      output: combined.slice(0, idx).trim().slice(-4000),
    };
  }

  async readHarborReward(verifierRoot = ".harbor_logs/verifier") {
    for (const [kind, filename] of [
      ["json", "reward.json"],
      ["text", "reward.txt"],
    ]) {
      const check = await this.exec(
        `if [ -f ${shellQuote(`${verifierRoot}/${filename}`)} ]; then cat ${shellQuote(`${verifierRoot}/${filename}`)}; elif [ -f /logs/verifier/${filename} ]; then cat /logs/verifier/${filename}; else echo __MISSING__; fi`,
        10_000,
      );
      const raw = check.stdout.trim();
      if (raw && raw !== "__MISSING__") {
        return { kind, rewards: parseHarborRewards(kind, raw), raw };
      }
    }
    throw new Error("Verifier did not write /logs/verifier/reward.json or reward.txt");
  }

  async tombstone() {
    await postEnvBondOp(
      this.opUrl,
      { op: "tombstone", instance_id: this.instanceId },
      this.fetchImpl,
    );
  }
}

function nextIlvmInputForPhase(state, mode) {
  switch (state.phase) {
    case "Pending":
      return mode === "oracle"
        ? { kind: "StartProvisionOracle" }
        : { kind: "StartProvisionAgent" };
    case "ReadyToRun":
      return mode === "oracle"
        ? { kind: "StartExecuteOracle" }
        : { kind: "StartExecuteAgent" };
    case "NeedsInterrupt":
      return { kind: "StartInterruptTimedOutAgent" };
    case "ReadyForTests":
      return { kind: "StartUploadTests" };
    case "ReadyToVerify":
      return { kind: "StartVerifyTrial" };
    case "ReadyForTrajectory":
      return { kind: "StartExportTrajectory" };
    case "ReleasingSandbox":
      return { kind: "StartReleaseSandbox" };
    default:
      throw new Error(`Unexpected ILVM HarborEvalTrial phase: ${state.phase}`);
  }
}

/**
 * Executes ONE Harbor evaluation trial (`oracle` or `agent` mode) strictly governed by
 * the Z3-proved ILVM `harbor_eval_trial_v1` FSM (`OnViolation = "FailFast"`).
 */
export async function runHarborTrial({
  taskDir,
  mode = "oracle",
  envBondUrl,
  sandboxProxy = null,
  hostUrl = null,
  apiKey = null,
  agentProvider = "anthropic",
  agentModel = "claude-sonnet-4-6",
  agentSystemPrompt = null,
  agentTimeoutMs = null,
  verifierTimeoutMs = null,
  dockerImage = null,
  networkPolicy = { type: "offline" },
  persistEvalRun = false,
  fetchImpl = globalThis.fetch,
  onTransition,
}) {
  if (mode !== "oracle" && mode !== "agent") {
    throw new Error(`Invalid Harbor trial mode '${mode}'; expected 'oracle' or 'agent'`);
  }
  const task = loadHarborTask(taskDir);
  const opUrl = normalizeEnvBondOpUrl(envBondUrl);
  const effectiveAgentTimeoutMs = Number(agentTimeoutMs ?? task.agentTimeoutMs);
  const effectiveVerifierTimeoutMs = Number(verifierTimeoutMs ?? task.verifierTimeoutMs);
  const effectiveImage = dockerImage || task.dockerImage;
  const trialId = `htr_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  const tStart = performance.now();

  const tracePhases = [];
  let sessionId = null;
  let agentId = null;
  let lastError = null;

  const authHeaders = apiKey
    ? { "x-api-key": apiKey, "content-type": "application/json" }
    : { "content-type": "application/json" };

  const port = {
    async execute(effect, state) {
      try {
        switch (effect.kind) {
          case "ProvisionTrialSandbox": {
            const prov = await postEnvBondOp(
              opUrl,
              {
                op: "provision",
                template_id: effectiveImage,
                workspace_id: "harbor",
                session_id: trialId,
                mount_memory_stores: [],
                network_policy: networkPolicy,
              },
              fetchImpl,
            );
            if (prov.body?.status !== "ok" || !prov.body?.instance_id) {
              lastError = `provision failed: ${JSON.stringify(prov.body)}`;
              return { kind: "Rejected" };
            }
            const instanceId = prov.body.instance_id;
            const claim = await postEnvBondOp(
              opUrl,
              {
                op: "claim_lease",
                instance_id: instanceId,
                expected_epoch: Number(prov.body.epoch ?? 0),
                owner_id: trialId,
                ttl_ms: Math.max(60_000, effectiveAgentTimeoutMs + effectiveVerifierTimeoutMs + 30_000),
              },
              fetchImpl,
            );
            if (claim.body?.status !== "ok") {
              await postEnvBondOp(opUrl, { op: "tombstone", instance_id: instanceId }, fetchImpl).catch(() => {});
              lastError = `claim_lease failed: ${JSON.stringify(claim.body)}`;
              return { kind: "Rejected" };
            }
            const client = new EnvBondTrialClient({
              opUrl,
              instanceId,
              epoch: Number(claim.body.epoch ?? 1),
              fetchImpl,
            });
            // Seed task's `environment/` workspace files (never `solution/` or `tests/`!)
            if (task.workspaceSeedFiles.length > 0) {
              await client.uploadDirFiles("", task.workspaceSeedFiles);
            }
            if (sandboxProxy && mode === "agent") {
              sandboxProxy.bindActiveTrial(instanceId);
            }
            return {
              kind: "ProvisionTrialSandboxOk",
              value: { client, instanceId, trialId },
            };
          }

          case "RunOracleSolution": {
            const handle = effect.sb;
            if (!handle?.client) return { kind: "Rejected" };
            if (!task.solutionFiles.some((f) => f.path === "solve.sh")) {
              lastError = `Task '${task.id}' has no solution/solve.sh for oracle mode`;
              return { kind: "Rejected" };
            }
            await handle.client.uploadDirFiles(".harbor_solution", task.solutionFiles);
            const res = await handle.client.runShellScript(".harbor_solution/solve.sh", {
              envVars: task.env,
              timeoutMs: effectiveAgentTimeoutMs,
            });
            if (res.exitCode !== 0) {
              lastError = `Oracle solve.sh exited ${res.exitCode}: ${res.output.slice(-300)}`;
              return { kind: "RunOracleSolutionOk", value: false };
            }
            return { kind: "RunOracleSolutionOk", value: true };
          }

          case "StartAndWaitAgent": {
            const handle = effect.sb;
            if (!handle?.client || !hostUrl) {
              lastError = "Agent mode requires hostUrl pointing to a running OpenMA v2 openma-host";
              return { kind: "Rejected" };
            }
            const base = hostUrl.replace(/\/+$/, "");

            const agtRes = await fetchImpl(`${base}/v1/agents`, {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({
                name: `Harbor Eval Agent (${task.id})`,
                provider: agentProvider,
                model: agentModel,
                system:
                  agentSystemPrompt ||
                  "You are solving a Harbor benchmark task inside the workspace directory. Use read_file, write_file, list_dir, and bash tools to inspect files, implement the solution, verify your changes, and then reply concisely.",
                spec: {
                  shield_level: "Standard",
                },
              }),
            });
            if (!agtRes.ok) {
              lastError = `POST /v1/agents failed (${agtRes.status}): ${await agtRes.text()}`;
              return { kind: "StartAndWaitAgentOk", value: "Failed" };
            }
            const agt = await agtRes.json();
            agentId = agt.agent_id || agt.id;

            const sessRes = await fetchImpl(`${base}/v1/sessions`, {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({
                agent_id: agentId,
                config: {
                  shield_level: "Standard",
                  max_steps: 24,
                  max_session_steps: 24,
                  harbor_trial_id: trialId,
                  harbor_task_id: task.id,
                },
              }),
            });
            if (!sessRes.ok) {
              lastError = `POST /v1/sessions failed (${sessRes.status}): ${await sessRes.text()}`;
              return { kind: "StartAndWaitAgentOk", value: "Failed" };
            }
            const sess = await sessRes.json();
            sessionId = sess.session_id || sess.id;

            const msgRes = await fetchImpl(`${base}/v1/sessions/${sessionId}/events`, {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({
                thread_id: "main",
                events: [{ type: "user.message", payload: { text: task.instruction } }],
              }),
            });
            if (!msgRes.ok) {
              lastError = `POST /v1/sessions/${sessionId}/events failed (${msgRes.status})`;
              return { kind: "StartAndWaitAgentOk", value: "Failed" };
            }

            // Poll session thread until `session.status_idle` or `effectiveAgentTimeoutMs`
            const deadline = Date.now() + effectiveAgentTimeoutMs;
            while (Date.now() < deadline) {
              const evsRes = await fetchImpl(
                `${base}/v1/sessions/${sessionId}/events?thread_id=main&limit=200`,
                { headers: authHeaders },
              );
              if (evsRes.ok) {
                const page = await evsRes.json();
                const list = Array.isArray(page.data) ? page.data : [];
                const hasIdle = list.some((e) => e.event_type === "session.status_idle");
                const termErrEv = list.find(
                  (e) =>
                    e.event_type === "session.status_terminated" ||
                    (e.event_type === "session.error" &&
                      e.payload?.retry_status?.type === "terminal"),
                );
                if (hasIdle) {
                  return { kind: "StartAndWaitAgentOk", value: "Settled" };
                }
                if (termErrEv) {
                  lastError =
                    termErrEv.payload?.message ||
                    `Session terminated with ${termErrEv.event_type}`;
                  return { kind: "StartAndWaitAgentOk", value: "Failed" };
                }
              }
              await new Promise((r) => setTimeout(r, 80));
            }
            return { kind: "StartAndWaitAgentOk", value: "TimedOut" };
          }

          case "InterruptAgentSession": {
            if (!hostUrl || !sessionId) return { kind: "InterruptAgentSessionOk", value: false };
            const base = hostUrl.replace(/\/+$/, "");
            await fetchImpl(`${base}/v1/sessions/${sessionId}/events`, {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({
                thread_id: "main",
                events: [{ type: "user.interrupt", payload: { reason: "harbor_agent_timeout" } }],
              }),
            }).catch(() => {});
            await new Promise((r) => setTimeout(r, 150));
            return { kind: "InterruptAgentSessionOk", value: true };
          }

          case "UploadVerifierTests": {
            const handle = effect.sb;
            if (!handle?.client) return { kind: "Rejected" };
            // Anti-cheat guarantee (`INV_HET_ANTI_CHEAT_TEST_ISOLATION`):
            // tests/ is ONLY uploaded here AFTER agent/oracle has finished or been interrupted!
            await handle.client.uploadDirFiles(".harbor_tests", task.testFiles);
            await handle.client.exec("mkdir -p .harbor_logs/verifier", 10_000);
            return { kind: "UploadVerifierTestsOk", value: true };
          }

          case "RunVerifierTests": {
            const handle = effect.sb;
            if (!handle?.client) return { kind: "Rejected" };
            const verRes = await handle.client.runShellScript(".harbor_tests/test.sh", {
              envVars: {
                ...task.env,
                HARBOR_VERIFIER_LOG_DIR: ".harbor_logs/verifier",
              },
              timeoutMs: effectiveVerifierTimeoutMs,
            });
            const rewardObj = await handle.client.readHarborReward(".harbor_logs/verifier");
            return {
              kind: "RunVerifierTestsOk",
              value: {
                rewards: rewardObj.rewards,
                reward_source: rewardObj.kind,
                test_exit_code: verRes.exitCode,
                test_output_tail: verRes.output,
              },
            };
          }

          case "ExportAtifTrajectory": {
            if (!hostUrl || !sessionId) return { kind: "Rejected" };
            const base = hostUrl.replace(/\/+$/, "");
            const trRes = await fetchImpl(
              `${base}/v1/sessions/${sessionId}/trajectory?format=atif`,
              { headers: authHeaders },
            );
            if (!trRes.ok) {
              lastError = `GET /trajectory?format=atif failed (${trRes.status})`;
              return { kind: "Rejected" };
            }
            const atif = await trRes.json();
            return { kind: "ExportAtifTrajectoryOk", value: atif };
          }

          case "ReleaseTrialSandbox": {
            const handle = effect.sb;
            if (sandboxProxy) sandboxProxy.clearActiveTrial();
            if (handle?.client) {
              await handle.client.tombstone();
            }
            return { kind: "ReleaseTrialSandboxOk", value: true };
          }

          default:
            return { kind: "Ambiguous" };
        }
      } catch (err) {
        lastError = String(err?.message || err);
        return { kind: "Rejected" };
      }
    },
  };

  let machine = initialMachine();
  while (machine.state.phase !== "Completed" && machine.state.phase !== "Failed") {
    const input = nextIlvmInputForPhase(machine.state, mode);
    const step = await driveAsync(machine, input, port, {
      policy: "FailFast",
      maxSteps: 4,
      onTransition: (inp, cur, effs) => {
        tracePhases.push(cur.state.phase);
        if (onTransition) onTransition(inp, cur, effs);
      },
    });
    machine = step.machine;
  }

  const elapsedMs = Number((performance.now() - tStart).toFixed(2));
  const summary = {
    schema: "openma-harbor-trial/1",
    ilvm_protocol: "harbor_eval_trial_v1",
    trial_id: trialId,
    task_id: task.id,
    task_digest: task.digest,
    mode,
    phase: machine.state.phase,
    ok: machine.state.phase === "Completed",
    sandbox_lifecycle: machine.state.sandbox,
    tests_uploaded: machine.state.tests_uploaded,
    agent_timed_out: machine.state.agent_timed_out,
    reward_recorded: machine.state.reward_recorded,
    rewards: machine.state.verifier_report?.rewards ?? null,
    verifier: machine.state.verifier_report ?? null,
    session_id: sessionId,
    agent_id: agentId,
    trajectory_schema_version: machine.state.trajectory?.schema_version ?? null,
    trajectory: machine.state.trajectory ?? null,
    error: machine.state.phase === "Failed" ? lastError : null,
    elapsed_ms: elapsedMs,
    trace_phases: tracePhases,
  };

  if (persistEvalRun && hostUrl) {
    const base = hostUrl.replace(/\/+$/, "");
    await fetchImpl(`${base}/v1/bonds`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        bond_id: trialId,
        kind: "eval_run",
        endpoint: `harbor://${task.id}`,
        status: summary.ok ? "completed" : "failed",
        config: {
          schema: summary.schema,
          task_id: summary.task_id,
          task_digest: summary.task_digest,
          mode: summary.mode,
          rewards: summary.rewards,
          session_id: summary.session_id,
          trajectory_schema_version: summary.trajectory_schema_version,
          elapsed_ms: summary.elapsed_ms,
        },
      }),
    }).catch(() => {});
  }

  return summary;
}
