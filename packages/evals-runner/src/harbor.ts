// Harbor-format trials on managed Sessions, advanced one step per tick
// through `@open-managed-agents/session-fsm/eval-trial` (`INV-S11`, `INV-L8`):
//
//   pending ─start─▶ provisioning ─▶ agent ─▶ verifying ─▶ done
//
//   provisioning  Session created on the environment that selects the
//                 task's SANDBOX_IMAGES alias. agent mode sends
//                 instruction.md as the first user.message right away
//                 (provisioning is then instantaneous); oracle mode waits
//                 for the sandbox, then starts solution/solve.sh detached.
//   agent         agent mode: wait for the turn to settle; at the task's
//                 agent timeout interrupt it (Harbor still grades).
//                 oracle mode: poll solve.sh.
//   verifying     tests/ uploaded only now, test.sh runs detached in the
//                 same sandbox and is polled; reward.json / reward.txt read.
//
// Long steps never hold a request open: they run in the background inside
// the sandbox (state under /oma/eval, ADR 0016) and are polled each tick,
// which fits the Cloudflare cron budget and Node's scheduler alike.

import {
  DEFAULT_EVAL_CONCURRENCY,
  DEFAULT_EVAL_INTERRUPT_GRACE_MS,
  DEFAULT_EVAL_PROVISION_TIMEOUT_MS,
  selectNextEvalTrialSlots,
  summarizeEvalTask,
  type EvalTrialEffect,
  type EvalTrialMode,
} from "@open-managed-agents/session-fsm/eval-trial";
import {
  fetchImageRuntimeConfig,
  killDetached,
  pollDetached,
  readHarborVerification,
  requireAgentWorkdir,
  runInTask,
  startHarborOracle,
  startHarborVerifier,
  UnsupportedHarborTaskError,
  type HarborTask,
  type HarborTrialSandbox,
  type TaskRuntime,
} from "@open-managed-agents/harbor-tasks";
import type { EvalBenchmarkStore } from "./benchmarks";
import { EvalRuntimeError, type EvalSessionRuntime } from "./runtime";
import { stepTrialRecord } from "./trial-fsm-bridge";
import type { EvalRunRecord, EvalTaskResult, EvalTrialResult } from "./types";

export { DEFAULT_EVAL_CONCURRENCY };
export const DEFAULT_HARBOR_CONCURRENCY = DEFAULT_EVAL_CONCURRENCY;

export interface HarborAdvanceDeps {
  runtime: EvalSessionRuntime;
  benchmarks: EvalBenchmarkStore;
  fetch?: typeof fetch;
  now: () => number;
}

const IMAGE_CONFIG_ATTEMPTS = 3;

/** HarborTrialSandbox over the Session sandbox (exec only; uploads use base64 chunks). */
export function sessionSandbox(runtime: EvalSessionRuntime, sessionId: string): HarborTrialSandbox {
  return {
    exec: async (command, timeout) => (await runtime.exec(sessionId, command, timeout ?? 60_000)).output,
    writeFile: async () => { throw new Error("writeFile is not available on a Session sandbox"); },
  };
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function harborMode(run: EvalRunRecord): EvalTrialMode {
  return run.mode === "oracle" ? "oracle" : "agent";
}

async function runEffects(runtime: EvalSessionRuntime, effects: readonly EvalTrialEffect[]): Promise<void> {
  for (const effect of effects) {
    if (effect.type === "interrupt_session") {
      await runtime.interrupt(effect.sessionId);
    } else if (effect.type === "release_sandbox") {
      await runtime.releaseSandbox(effect.sessionId).catch(() => undefined);
    }
  }
}

function failTrial(run: EvalRunRecord, trial: EvalTrialResult, error: string, now: number, tail?: string): readonly EvalTrialEffect[] {
  const effects = stepTrialRecord("harbor", harborMode(run), 1, trial, {
    type: "fail",
    nowMs: now,
    error,
  });
  if (tail) trial.verifier_output_tail = tail;
  return effects;
}

export async function advanceHarborRun(run: EvalRunRecord, deps: HarborAdvanceDeps): Promise<boolean> {
  if (!run.benchmark_id) throw new Error("harbor run has no benchmark_id");
  const tasks = new Map<string, Promise<HarborTask>>();
  // By content digest: the run reads the revision it was created with.
  const load = (task: EvalTaskResult) => {
    let pending = tasks.get(task.id);
    if (pending === undefined) { pending = deps.benchmarks.loadTask(run.benchmark_id!, task.id, task.digest); tasks.set(task.id, pending); }
    return pending;
  };
  let progressed = false;

  for (const task of run.tasks) {
    for (const trial of task.trials) {
      if (trial.status !== "running") continue;
      try {
        if (await advanceTrial(run, task, trial, await load(task), deps)) progressed = true;
      } catch (error) {
        progressed = true;
        const effects = noteFailure(run, trial, error, deps.now());
        await runEffects(deps.runtime, effects);
      }
    }
  }

  const limit = run.concurrency ?? DEFAULT_HARBOR_CONCURRENCY;
  const attempted = new Set<string>();
  while (true) {
    const slots = selectNextEvalTrialSlots(run.tasks, limit, attempted);
    if (slots.length === 0) break;
    const slot = slots[0]!;
    attempted.add(`${slot.taskIndex}:${slot.trialIndex}`);
    const task = run.tasks[slot.taskIndex]!;
    const trial = task.trials[slot.trialIndex]!;
    let harborTask: HarborTask;
    try { harborTask = await load(task); }
    catch (error) {
      const effects = failTrial(run, trial, message(error), deps.now());
      await runEffects(deps.runtime, effects);
      progressed = true;
      continue;
    }
    const outcome = await startTrial(run, task, trial, harborTask, deps);
    if (outcome !== "unchanged") progressed = true;
    if (outcome === "deferred") break; // e.g. rate limited: try again next tick
  }

  for (const task of run.tasks) summariseHarborTask(task);
  return progressed;
}

/** Transient errors are retried a few times within a phase before failing. */
function noteFailure(run: EvalRunRecord, trial: EvalTrialResult, error: unknown, now: number): readonly EvalTrialEffect[] {
  if (error instanceof UnsupportedHarborTaskError) {
    return failTrial(run, trial, error.message, now);
  }
  return stepTrialRecord("harbor", harborMode(run), 1, trial, {
    type: "transient_phase_error",
    nowMs: now,
    error: message(error),
  });
}

async function resolveTaskRuntime(task: EvalTaskResult, harborTask: HarborTask, alias: string, deps: HarborAdvanceDeps): Promise<"ready" | "retry" | string> {
  if (task.runtime) return "ready";
  const known = deps.runtime.imageRuntime?.(alias) ?? null;
  if (known) { task.runtime = known; return "ready"; }
  try {
    const config = await fetchImageRuntimeConfig(harborTask.image, deps.fetch ? { fetch: deps.fetch } : {});
    task.runtime = { workdir: config.workingDir, env: config.env };
    return "ready";
  } catch (error) {
    task.runtime_attempts = (task.runtime_attempts ?? 0) + 1;
    if (task.runtime_attempts < IMAGE_CONFIG_ATTEMPTS) return "retry";
    return `Could not read the image config of ${harborTask.image}: ${message(error)}`;
  }
}

async function startTrial(
  run: EvalRunRecord,
  task: EvalTaskResult,
  trial: EvalTrialResult,
  harborTask: HarborTask,
  deps: HarborAdvanceDeps,
): Promise<"started" | "failed" | "deferred" | "unchanged"> {
  const mode = harborMode(run);
  const now = deps.now();
  const alias = deps.runtime.imageAlias(harborTask.image);
  if (alias === null) {
    await runEffects(deps.runtime, failTrial(run, trial, `Image ${harborTask.image} is not in this deployment's SANDBOX_IMAGES catalog`, now));
    return "failed";
  }
  task.image_alias = alias;
  const resolved = await resolveTaskRuntime(task, harborTask, alias, deps);
  if (resolved === "retry") return "deferred";
  if (resolved !== "ready") {
    await runEffects(deps.runtime, failTrial(run, trial, resolved, now));
    return "failed";
  }
  try {
    if (mode !== "oracle") requireAgentWorkdir(harborTask, task.runtime!.workdir);
    run.environments ??= {};
    const environmentId = run.environments[alias] ?? await deps.runtime.environmentForImage(alias);
    run.environments[alias] = environmentId;
    const agentId = mode === "oracle" ? await deps.runtime.oracleAgentId() : run.agent_id;
    if (!agentId) throw new Error("agent_id is required for agent mode");
    const sessionId = await deps.runtime.createSession({
      agentId,
      environmentId,
      title: `eval ${run.id} · ${task.id} #${trial.trial_index}`,
      metadata: { oma_eval_run: run.id, oma_eval_task: task.id, oma_eval_trial: String(trial.trial_index) },
    });
    stepTrialRecord("harbor", mode, 1, trial, {
      type: "start_provisioning",
      sessionId,
      nowMs: now,
    });
    if (mode !== "oracle") {
      const messageEventId = await deps.runtime.sendUserMessage(sessionId, harborTask.instruction);
      stepTrialRecord("harbor", mode, 1, trial, {
        type: "enter_agent",
        nowMs: deps.now(),
        messageEventId,
      });
    }
    return "started";
  } catch (error) {
    if (error instanceof EvalRuntimeError && error.retryable && trial.session_id === undefined) {
      trial.error = message(error);
      return "deferred";
    }
    if (trial.status === "running") {
      const effects = noteFailure(run, trial, error, deps.now());
      await runEffects(deps.runtime, effects);
      return "started";
    }
    await runEffects(deps.runtime, failTrial(run, trial, message(error), deps.now()));
    return "failed";
  }
}

async function startVerifier(run: EvalRunRecord, trial: EvalTrialResult, harborTask: HarborTask, sandbox: HarborTrialSandbox, runtime: TaskRuntime, now: number) {
  await startHarborVerifier(harborTask, sandbox, runtime);
  stepTrialRecord("harbor", harborMode(run), 1, trial, {
    type: "enter_verifying",
    nowMs: now,
  });
}

async function advanceTrial(
  run: EvalRunRecord,
  task: EvalTaskResult,
  trial: EvalTrialResult,
  harborTask: HarborTask,
  deps: HarborAdvanceDeps,
): Promise<boolean> {
  const mode = harborMode(run);
  const sessionId = trial.session_id;
  if (!sessionId) {
    await runEffects(deps.runtime, failTrial(run, trial, "running trial has no session", deps.now()));
    return true;
  }
  const now = deps.now();
  const sandbox = sessionSandbox(deps.runtime, sessionId);
  const runtime: TaskRuntime = { workdir: task.runtime?.workdir ?? null, env: task.runtime?.env ?? {} };
  const agentDeadline = (started: string | undefined) =>
    harborTask.agentTimeoutSec === null || started === undefined ? null : Date.parse(started) + harborTask.agentTimeoutSec * 1000;

  if (trial.phase === "provisioning") {
    if (mode !== "oracle") {
      const messageEventId = await deps.runtime.sendUserMessage(sessionId, harborTask.instruction);
      stepTrialRecord("harbor", mode, 1, trial, {
        type: "enter_agent",
        nowMs: deps.now(),
        messageEventId,
      });
      return true;
    }
    // oracle mode only: no turn starts the sandbox, so ask for it.
    if (!(await deps.runtime.ensureSandbox(sessionId))) {
      if (trial.started_at && now - Date.parse(trial.started_at) > DEFAULT_EVAL_PROVISION_TIMEOUT_MS) {
        await runEffects(
          deps.runtime,
          failTrial(run, trial, `sandbox did not start within ${DEFAULT_EVAL_PROVISION_TIMEOUT_MS / 60_000} minutes`, now),
        );
        return true;
      }
      return false;
    }
    await startHarborOracle(harborTask, sandbox, runtime);
    stepTrialRecord("harbor", mode, 1, trial, {
      type: "enter_agent",
      nowMs: deps.now(),
    });
    return true;
  }

  if (trial.phase === "agent" && mode === "oracle") {
    const state = await pollDetached(sandbox, "oracle");
    if (!state.done) {
      const deadline = agentDeadline(trial.agent_started_at);
      if (deadline === null || now <= deadline) return false;
      await killDetached(sandbox, "oracle");
      trial.agent_timed_out = true;
    }
    await startVerifier(run, trial, harborTask, sandbox, runtime, deps.now());
    return true;
  }

  if (trial.phase === "agent") {
    if (!trial.message_event_id) {
      await runEffects(deps.runtime, failTrial(run, trial, "agent trial has no message id", now));
      return true;
    }
    const settled = await deps.runtime.settledAfter(sessionId, trial.message_event_id);
    if (!settled.settled) {
      if (trial.interrupted_at) {
        if (now - Date.parse(trial.interrupted_at) > DEFAULT_EVAL_INTERRUPT_GRACE_MS) {
          await runEffects(
            deps.runtime,
            failTrial(run, trial, `agent did not stop within ${DEFAULT_EVAL_INTERRUPT_GRACE_MS / 1000}s after the timeout interrupt`, now),
          );
          return true;
        }
        return false;
      }
      const deadline = agentDeadline(trial.agent_started_at);
      if (deadline === null || now <= deadline) return false;
      // Harbor stops the agent at its timeout and still runs the verifier.
      const effects = stepTrialRecord("harbor", mode, 1, trial, {
        type: "interrupt_agent",
        nowMs: now,
      });
      await runEffects(deps.runtime, effects);
      return true;
    }
    trial.stop_reason = settled.stopReason;
    if (settled.stopReason === "session_not_found" || settled.stopReason === "terminated") {
      await runEffects(
        deps.runtime,
        failTrial(run, trial, `Session ${settled.stopReason === "terminated" ? "terminated" : "disappeared"} before grading`, now),
      );
      return true;
    }
    // ADR 0016: the agent's commands ran in the workspace root, which must be
    // the image WORKDIR, or the score is not comparable with Harbor's.
    const expected = requireAgentWorkdir(harborTask, runtime.workdir);
    const probe = (await runInTask(sandbox, `printf '__OMA_PWD__%s__OMA_PWD__' "$(pwd)"`, { workdir: null })).output;
    const observed = /__OMA_PWD__(.*?)__OMA_PWD__/su.exec(probe)?.[1] ?? probe;
    if (observed !== expected) {
      await runEffects(deps.runtime, failTrial(run, trial, `agent workspace root is ${observed}, image WORKDIR is ${expected}`, now));
      return true;
    }
    await startVerifier(run, trial, harborTask, sandbox, runtime, deps.now());
    return true;
  }

  if (trial.phase === "verifying") {
    const state = await pollDetached(sandbox, "verifier");
    if (!state.done) {
      const started = trial.verify_started_at ? Date.parse(trial.verify_started_at) : now;
      if (now - started <= harborTask.verifierTimeoutSec * 1000 + 30_000) return false;
      await killDetached(sandbox, "verifier");
      const effects = failTrial(run, trial, `verifier timed out after ${harborTask.verifierTimeoutSec}s`, now);
      await runEffects(deps.runtime, effects);
      return true;
    }
    let postEffects: readonly EvalTrialEffect[] = [];
    try {
      const verification = await readHarborVerification(sandbox, runtime, state.exitCode);
      trial.rewards = verification.rewards;
      const computedReward = verification.rewards.reward ?? (Object.keys(verification.rewards).length === 1 ? Object.values(verification.rewards)[0] : undefined);
      trial.test_exit_code = verification.testExitCode;
      trial.verifier_output_tail = verification.testOutputTail;
      if (computedReward === undefined) {
        postEffects = failTrial(run, trial, `reward.json has no "reward" key (keys: ${Object.keys(verification.rewards).join(", ")})`, deps.now());
      } else {
        postEffects = stepTrialRecord("harbor", mode, 1, trial, {
          type: "complete",
          nowMs: deps.now(),
          reward: computedReward,
        });
      }
    } catch (error) {
      trial.test_exit_code = state.exitCode;
      postEffects = failTrial(run, trial, message(error), deps.now(), (error as { testOutputTail?: string }).testOutputTail);
    }
    await runEffects(deps.runtime, postEffects);
    return true;
  }

  await runEffects(deps.runtime, failTrial(run, trial, `unknown trial phase ${String(trial.phase)}`, now));
  return true;
}

/**
 * Harbor's mean metric: every finished trial counts, an errored trial as 0.
 * A task is completed once all its trials finished and at least one was
 * graded; failed when none could be graded.
 */
export function summariseHarborTask(task: EvalTaskResult) {
  const summary = summarizeEvalTask("harbor", task.trials);
  task.trial_total = summary.trialTotal;
  task.trial_pass_count = summary.trialPassCount;
  if (summary.meanReward !== undefined) task.mean_reward = summary.meanReward;
  task.status = summary.status;
  if (summary.error !== undefined) task.error = summary.error;
  else delete task.error;
}
