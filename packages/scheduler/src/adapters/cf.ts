// Cloudflare Workers Scheduler adapter — bridges wrangler `triggers.crons`
// (`scheduled(controller, env, ctx)`) into the shared ScheduleRunner.
//
// Wrangler owns the tick cadence; this adapter runs matching jobs through the
// shared gate -> singleton -> distributed-lease -> handler pipeline.

import type {
  CronHandler,
  RegisteredJob,
  RunJobOptions,
  ScheduleRunOutcome,
  ScheduleRunnerOptions,
  Scheduler,
} from "../ports";
import { createScheduleRunner } from "../runner";

export interface CfScheduler extends Scheduler {
  /** Schedule every job matching `cronExpr` independently via `ctx.waitUntil`
   *  so a slow job cannot block sibling jobs on the same tick. */
  dispatchWithWaitUntil(
    cronExpr: string,
    waitUntil: (promise: Promise<unknown>) => void,
    opts?: RunJobOptions,
  ): string[];
}

export function createCfScheduler(opts: ScheduleRunnerOptions = {}): CfScheduler {
  const runner = createScheduleRunner(opts);

  return {
    register(job) {
      runner.register(job);
    },
    start() {},
    stop() {},
    list() {
      return runner.list();
    },
    run(name, runOpts) {
      return runner.run(name, runOpts);
    },
    dispatch(cronExpr, runOpts) {
      return runner.dispatch(cronExpr, runOpts);
    },
    dispatchWithWaitUntil(cronExpr, waitUntil, runOpts) {
      const dispatched: string[] = [];
      for (const job of runner.list()) {
        if (job.cron !== cronExpr) continue;
        dispatched.push(job.name);
        waitUntil(runner.run(job.name, runOpts));
      }
      return dispatched;
    },
  };
}

export type { CronHandler, RegisteredJob, ScheduleRunOutcome };
