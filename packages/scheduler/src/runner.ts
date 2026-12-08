// Shared Sans-I/O schedule execution engine used by every runtime adapter
// (Node croner, Cloudflare Workers scheduled(), HTTP cron triggers, manual tests).

import type {
  RegisteredJob,
  RunJobOptions,
  ScheduleClock,
  ScheduleLease,
  ScheduleLogger,
  ScheduleRunOutcome,
  ScheduleRunnerOptions,
} from "./ports";

export interface ScheduleRunner {
  register(job: RegisteredJob): void;
  list(): readonly RegisteredJob[];
  get(name: string): RegisteredJob | undefined;
  run(name: string, opts?: RunJobOptions): Promise<ScheduleRunOutcome>;
  dispatch(cronExpr: string, opts?: RunJobOptions): Promise<ScheduleRunOutcome[]>;
}

const defaultClock: ScheduleClock = { now: () => new Date() };
const defaultLogger: ScheduleLogger = {
  warn: (ctx, msg) => console.warn(msg, ctx),
  error: (ctx, msg) => console.error(msg, ctx),
};

function randomOwnerId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `scheduler:${hex}`;
}

export function createScheduleRunner(opts: ScheduleRunnerOptions = {}): ScheduleRunner {
  const clock = opts.clock ?? defaultClock;
  const logger = opts.logger ?? defaultLogger;
  const ownerId = opts.ownerId ?? randomOwnerId();
  const leasePort = opts.lease;
  const jobs = new Map<string, RegisteredJob>();
  const inFlight = new Set<string>();
  const lastCompletedMs = new Map<string, number>();

  const emit = (outcome: ScheduleRunOutcome): ScheduleRunOutcome => {
    opts.onOutcome?.(outcome);
    return outcome;
  };

  async function runJob(job: RegisteredJob, runOpts?: RunJobOptions): Promise<ScheduleRunOutcome> {
    const now = runOpts?.now ?? clock.now();
    const nowMs = now.getTime();
    const force = runOpts?.force === true;

    if (!force && job.utcGate !== undefined) {
      if (now.getUTCHours() !== job.utcGate.hour || now.getUTCMinutes() !== job.utcGate.minute) {
        return emit({ job: job.name, status: "skipped", reason: "gated" });
      }
    }

    if (!force && job.minIntervalMs !== undefined && job.minIntervalMs > 0) {
      const prev = lastCompletedMs.get(job.name);
      if (prev !== undefined && nowMs - prev < job.minIntervalMs) {
        return emit({ job: job.name, status: "skipped", reason: "min_interval" });
      }
    }

    const enforceSingleton = job.singleton !== false;
    if (enforceSingleton && inFlight.has(job.name)) {
      return emit({ job: job.name, status: "skipped", reason: "in_flight" });
    }

    inFlight.add(job.name);
    let activeLease: ScheduleLease | null = null;
    let cooldownLease: ScheduleLease | null = null;
    const startedAt = clock.now().getTime();

    try {
      if (leasePort && !force && job.minIntervalMs !== undefined && job.minIntervalMs > 0) {
        const cooldownKey = `cooldown:${job.lease?.key ?? `job:${job.name}`}`;
        cooldownLease = await leasePort.tryAcquire({
          key: cooldownKey,
          ownerId,
          ttlMs: job.minIntervalMs,
        });
        if (cooldownLease === null) {
          return emit({ job: job.name, status: "skipped", reason: "min_interval" });
        }
      }

      if (leasePort && job.lease !== undefined) {
        const leaseKey = job.lease.key ?? `job:${job.name}`;
        activeLease = await leasePort.tryAcquire({
          key: leaseKey,
          ownerId,
          ttlMs: job.lease.ttlMs,
        });
        if (activeLease === null) {
          // Release any cooldown marker we just claimed because another replica is actively running.
          await cooldownLease?.release().catch(() => undefined);
          return emit({ job: job.name, status: "skipped", reason: "lease_held" });
        }
      }

      const signal = runOpts?.signal ?? new AbortController().signal;
      await Promise.resolve(
        job.handler({
          jobName: job.name,
          scheduledAt: now,
          signal,
        }),
      );

      const finishedAt = clock.now().getTime();
      lastCompletedMs.set(job.name, finishedAt);
      // Cooldown lease intentionally stays until its TTL expires so stateless
      // isolates / sibling replicas observe `minIntervalMs`.
      return emit({
        job: job.name,
        status: "completed",
        durationMs: Math.max(0, finishedAt - startedAt),
      });
    } catch (error) {
      // Failed run releases cooldown so the next scheduled tick can retry.
      await cooldownLease?.release().catch(() => undefined);
      const durationMs = Math.max(0, clock.now().getTime() - startedAt);
      logger.warn({ op: `scheduler.${job.name}.failed`, job: job.name, duration_ms: durationMs, err: error }, `scheduled job ${job.name} failed`);
      return emit({
        job: job.name,
        status: "failed",
        durationMs,
        error,
      });
    } finally {
      await activeLease?.release().catch((err) => {
        logger.warn({ op: `scheduler.${job.name}.lease_release_failed`, job: job.name, err }, `failed to release lease for ${job.name}`);
      });
      inFlight.delete(job.name);
    }
  }

  return {
    register(job) {
      if (!job.name.trim()) throw new TypeError("Scheduled job name must be non-empty");
      if (!job.cron.trim()) throw new TypeError(`Scheduled job "${job.name}" cron expression must be non-empty`);
      if (jobs.has(job.name)) {
        throw new Error(`Scheduled job "${job.name}" is already registered`);
      }
      if (job.lease !== undefined && (!Number.isSafeInteger(job.lease.ttlMs) || job.lease.ttlMs <= 0)) {
        throw new RangeError(`Scheduled job "${job.name}" lease.ttlMs must be a positive integer`);
      }
      if (job.minIntervalMs !== undefined && (!Number.isSafeInteger(job.minIntervalMs) || job.minIntervalMs < 0)) {
        throw new RangeError(`Scheduled job "${job.name}" minIntervalMs must be a non-negative integer`);
      }
      jobs.set(job.name, job);
    },
    list() {
      return [...jobs.values()];
    },
    get(name) {
      return jobs.get(name);
    },
    async run(name, runOpts) {
      const job = jobs.get(name);
      if (!job) throw new Error(`Unknown scheduled job: ${name}`);
      return runJob(job, runOpts);
    },
    async dispatch(cronExpr, runOpts) {
      const outcomes: ScheduleRunOutcome[] = [];
      for (const job of jobs.values()) {
        if (job.cron !== cronExpr) continue;
        outcomes.push(await runJob(job, runOpts));
      }
      return outcomes;
    },
  };
}
