// Scheduler — runtime-agnostic cron & lease abstraction.
//
// Core engine:
//   - `createScheduleRunner` (`./runner`) — enforces UTC wall-clock gates,
//     minimum intervals, in-process single-flight, and pluggable distributed
//     leases (`ScheduleLeasePort`).
//
// Leases:
//   - `createMemoryScheduleLease` (`./lease/memory`) — single-instance / tests
//   - `createSqlScheduleLease` (`./lease/sql`) — portable atomic lease over
//     `kv_entries` across SQLite, Cloudflare D1, PostgreSQL, and MySQL.
//
// Runtime adapters:
//   - `createNodeScheduler` (`./node`) — `croner`-driven in-process scheduler
//   - `createCfScheduler` (`./cf`) — Cloudflare Workers `scheduled()` bridge
//   - `createManualScheduler` (`./manual`) — deterministic test/embedded driver
//   - `createHttpCronDispatcher` (`./http`) — Web Fetch HTTP cron endpoint

export type {
  CronHandler,
  JobLeasePolicy,
  RegisteredJob,
  RunJobOptions,
  ScheduleClock,
  ScheduleLease,
  ScheduleLeasePort,
  ScheduleLogger,
  ScheduleRunOutcome,
  ScheduleRunnerOptions,
  ScheduleSkipReason,
  ScheduledJobContext,
  Scheduler,
  UtcGate,
} from "./ports";
export { createScheduleRunner, type ScheduleRunner } from "./runner";
export { createMemoryScheduleLease } from "./lease/memory";
export {
  createSqlScheduleLease,
  DEFAULT_SCHEDULE_LEASE_TENANT,
  type SqlScheduleLeaseOptions,
} from "./lease/sql";
export { createCfScheduler, type CfScheduler } from "./adapters/cf";
export { createNodeScheduler, type NodeSchedulerOptions } from "./adapters/node";
export { createManualScheduler } from "./adapters/manual";
export { createHttpCronDispatcher, type HttpCronDispatcherOptions } from "./adapters/http";
