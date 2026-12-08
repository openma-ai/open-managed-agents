// Runtime-agnostic scheduler ports.
//
// Core abstractions:
//   - `ScheduleLeasePort` — pluggable distributed single-flight coordination
//     (in-memory for single-instance/tests, SQL `kv_entries` for multi-replica
//     Node & Cloudflare Workers).
//   - `RegisteredJob` — declarative job definition with schedule expression,
//     optional wall-clock gate, minimum interval, in-process singleton guard,
//     and distributed lease policy.
//   - `Scheduler` — unified runtime interface implemented by Node (`croner`),
//     Cloudflare (`scheduled()`), Manual (tests/embedded), and HTTP cron
//     adapters (Vercel / Fly / Kubernetes CronJob).

export interface ScheduleClock {
  now(): Date;
}

export interface ScheduleLogger {
  info?(ctx: Record<string, unknown>, msg: string): void;
  warn(ctx: Record<string, unknown>, msg: string): void;
  error?(ctx: Record<string, unknown>, msg: string): void;
}

export interface ScheduleLease {
  readonly key: string;
  readonly ownerId: string;
  readonly expiresAtMs: number;
  /** Release the lease iff this handle still owns it. Idempotent. */
  release(): Promise<void>;
  /** Extend the lease TTL from now iff this handle still owns it. */
  renew(ttlMs: number): Promise<boolean>;
}

export interface ScheduleLeasePort {
  /** Atomically acquire a time-bounded lease for `key`. Returns `null` when
   *  another holder currently holds an unexpired lease for `key`. */
  tryAcquire(input: {
    key: string;
    ownerId: string;
    ttlMs: number;
  }): Promise<ScheduleLease | null>;
}

export interface ScheduledJobContext {
  readonly jobName: string;
  readonly scheduledAt: Date;
  readonly signal: AbortSignal;
}

export type CronHandler = (ctx?: ScheduledJobContext) => Promise<void> | void;

export interface JobLeasePolicy {
  /** Lease key. Defaults to `job:<job.name>`. */
  key?: string;
  /** Maximum active run lease TTL in milliseconds before crash takeover. */
  ttlMs: number;
}

export interface UtcGate {
  hour: number;
  minute: number;
}

export interface RegisteredJob {
  name: string;
  cron: string;
  handler: CronHandler;
  /** Prevent overlapping executions within the same process (default: true). */
  singleton?: boolean;
  /** Optional distributed single-flight lease across replicas/isolates. */
  lease?: JobLeasePolicy;
  /** Optional minimum interval between successful runs in ms. Enforced
   *  in-memory and, when a `ScheduleLeasePort` is configured, across
   *  stateless isolates and multiple replicas. */
  minIntervalMs?: number;
  /** Optional UTC wall-clock gate (e.g. daily 03:00 UTC under a `* * * * *` tick). */
  utcGate?: UtcGate;
}

export type ScheduleSkipReason = "in_flight" | "lease_held" | "gated" | "min_interval";

export type ScheduleRunOutcome =
  | { readonly job: string; readonly status: "completed"; readonly durationMs: number }
  | { readonly job: string; readonly status: "skipped"; readonly reason: ScheduleSkipReason }
  | { readonly job: string; readonly status: "failed"; readonly durationMs: number; readonly error: unknown };

export interface RunJobOptions {
  /** Wall-clock timestamp for gate/interval evaluation (defaults to clock.now()). */
  now?: Date;
  /** Optional cancellation signal forwarded to the handler context. */
  signal?: AbortSignal;
  /** Bypass `utcGate` and `minIntervalMs` (active in-flight / lease guards still apply). */
  force?: boolean;
}

export interface ScheduleRunnerOptions {
  lease?: ScheduleLeasePort;
  /** Stable identifier for this process/isolate used in lease ownership diagnostics. */
  ownerId?: string;
  clock?: ScheduleClock;
  logger?: ScheduleLogger;
  /** Hook invoked whenever a job finishes, is skipped, or throws. */
  onOutcome?: (outcome: ScheduleRunOutcome) => void;
}

export interface Scheduler {
  register(job: RegisteredJob): void;
  list(): readonly RegisteredJob[];
  /** Execute a single registered job by name through gate -> singleton -> lease -> handler. */
  run(name: string, opts?: RunJobOptions): Promise<ScheduleRunOutcome>;
  /** Dispatch all registered jobs matching `cronExpr` sequentially. */
  dispatch(cronExpr: string, opts?: RunJobOptions): Promise<ScheduleRunOutcome[]>;
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}
