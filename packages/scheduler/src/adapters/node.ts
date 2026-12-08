// Node Scheduler adapter — drives the shared ScheduleRunner via `croner`.
// Each registered job becomes one Cron instance on start(); stop() cancels all.

import type {
  CronHandler,
  RegisteredJob,
  RunJobOptions,
  ScheduleRunOutcome,
  ScheduleRunnerOptions,
  Scheduler,
} from "../ports";
import { createScheduleRunner } from "../runner";

interface CronInstance {
  stop(): void;
}

interface CronCtor {
  new (
    cron: string,
    opts: { protect?: boolean; catch?: (err: unknown) => void },
    fn: () => void | Promise<void>,
  ): CronInstance;
}

export interface NodeSchedulerOptions extends ScheduleRunnerOptions {}

export function createNodeScheduler(opts: NodeSchedulerOptions = {}): Scheduler {
  const logger = opts.logger;
  const runner = createScheduleRunner(opts);
  const live: CronInstance[] = [];
  let started = false;

  return {
    register(job) {
      if (started) throw new Error("Scheduler.register called after start()");
      runner.register(job);
    },
    list() {
      return runner.list();
    },
    run(name: string, runOpts?: RunJobOptions): Promise<ScheduleRunOutcome> {
      return runner.run(name, runOpts);
    },
    dispatch(cronExpr: string, runOpts?: RunJobOptions): Promise<ScheduleRunOutcome[]> {
      return runner.dispatch(cronExpr, runOpts);
    },
    async start() {
      if (started) return;
      started = true;
      // Lazy-import croner so consumers that only use CF/manual/http adapters
      // don't need it installed.
      const Cron = (await import(/* @vite-ignore */ "croner" as string)).Cron as CronCtor;
      for (const job of runner.list()) {
        const c = new Cron(
          job.cron,
          {
            protect: job.singleton !== false,
            catch: (err) =>
              (logger ?? { warn: (ctx, m) => console.warn(m, ctx) }).warn(
                { op: `scheduler.${job.name}.cron_error`, job: job.name, err },
                `[scheduler] job=${job.name} threw`,
              ),
          },
          () => runner.run(job.name).then(() => undefined),
        );
        live.push(c);
      }
    },
    async stop() {
      for (const c of live) {
        try { c.stop(); } catch { /* noop */ }
      }
      live.length = 0;
      started = false;
    },
  };
}

export type { CronHandler, RegisteredJob, ScheduleRunOutcome };
