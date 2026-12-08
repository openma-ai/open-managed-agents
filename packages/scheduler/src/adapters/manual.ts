// Manual / in-memory Scheduler adapter — zero external timers or dependencies.
// Ideal for deterministic tests and embedded runtimes driven by an external clock.

import type {
  CronHandler,
  RegisteredJob,
  ScheduleRunOutcome,
  ScheduleRunnerOptions,
  Scheduler,
} from "../ports";
import { createScheduleRunner } from "../runner";

export function createManualScheduler(opts: ScheduleRunnerOptions = {}): Scheduler {
  const runner = createScheduleRunner(opts);
  return {
    register(job) {
      runner.register(job);
    },
    list() {
      return runner.list();
    },
    run(name, runOpts) {
      return runner.run(name, runOpts);
    },
    dispatch(cronExpr, runOpts) {
      return runner.dispatch(cronExpr, runOpts);
    },
    start() {},
    stop() {},
  };
}

export type { CronHandler, RegisteredJob, ScheduleRunOutcome };
