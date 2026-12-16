import type { Logger, MetricsRecorder } from "@open-managed-agents/observability";
import {
  isLeaseSafeFailure,
  processFailureRecord,
} from "@open-managed-agents/sql-client";
import { isFetchAbortRejection } from "./fetch-abort-rejection";

export const DEFAULT_PROCESS_FAILURE_MAX_FATALS = 5;
export const DEFAULT_PROCESS_FAILURE_WINDOW_MS = 60_000;

export interface ProcessFailureCircuitBreakerConfig {
  /** Maximum non-exempt fatals allowed within `windowMs` before tripping and exiting.
   *  The `(maxFatals + 1)`th fatal within `windowMs` trips the breaker and exits.
   *  Default: 5. */
  maxFatals?: number;
  /** Sliding window length in milliseconds. Default: 60_000. */
  windowMs?: number;
}

/**
 * Sliding-window circuit breaker for process-level failures. Allows isolated
 * attempt failures to be logged and recovered while still exiting if fatals
 * repeat faster than `maxFatals` per `windowMs`.
 */
export class ProcessFailureCircuitBreaker {
  readonly maxFatals: number;
  readonly windowMs: number;
  readonly #timestamps: number[] = [];

  constructor(config: ProcessFailureCircuitBreakerConfig = {}) {
    this.maxFatals = config.maxFatals ?? DEFAULT_PROCESS_FAILURE_MAX_FATALS;
    this.windowMs = config.windowMs ?? DEFAULT_PROCESS_FAILURE_WINDOW_MS;
    if (!Number.isInteger(this.maxFatals) || this.maxFatals < 0) {
      throw new RangeError("ProcessFailureCircuitBreaker maxFatals must be a non-negative integer");
    }
    if (!Number.isFinite(this.windowMs) || this.windowMs <= 0) {
      throw new RangeError("ProcessFailureCircuitBreaker windowMs must be a positive finite number");
    }
  }

  record(nowMs: number): { tripped: boolean; count: number } {
    const cutoff = nowMs - this.windowMs;
    while (this.#timestamps.length > 0 && this.#timestamps[0]! <= cutoff) {
      this.#timestamps.shift();
    }
    this.#timestamps.push(nowMs);
    return {
      tripped: this.#timestamps.length > this.maxFatals,
      count: this.#timestamps.length,
    };
  }

  reset(): void {
    this.#timestamps.length = 0;
  }

  count(nowMs?: number): number {
    if (nowMs === undefined) return this.#timestamps.length;
    const cutoff = nowMs - this.windowMs;
    return this.#timestamps.filter((timestamp) => timestamp > cutoff).length;
  }
}

export interface DbUnhandledRejectionNet {
  logger: Logger;
  metrics?: MetricsRecorder;
  /** Defaults to process.exit. Tests pass a stub. */
  exit?: (code: number) => void;
  /** Clock for the circuit breaker sliding window. Defaults to Date.now. */
  now?: () => number;
  /** Sliding-window circuit breaker or its configuration. Default: >5 fatals in 60s exits. */
  circuitBreaker?: ProcessFailureCircuitBreaker | ProcessFailureCircuitBreakerConfig;
}

let installed = false;
const breakersByDeps = new WeakMap<DbUnhandledRejectionNet, ProcessFailureCircuitBreaker>();

function resolveCircuitBreaker(deps: DbUnhandledRejectionNet): ProcessFailureCircuitBreaker {
  if (deps.circuitBreaker instanceof ProcessFailureCircuitBreaker) {
    return deps.circuitBreaker;
  }
  let breaker = breakersByDeps.get(deps);
  if (breaker === undefined) {
    breaker = new ProcessFailureCircuitBreaker(deps.circuitBreaker);
    breakersByDeps.set(deps, breaker);
  }
  return breaker;
}

/**
 * Last line of defence. Background loops and attempt-scoped workers already
 * isolate and clean up per-attempt state. Stray unhandled rejections and
 * uncaught exceptions log one structured fatal line, record metrics, and keep
 * the process alive unless non-exempt fatals trip the sliding-window circuit
 * breaker (> N fatals within the configured window).
 */
export function installDbUnhandledRejectionNet(
  deps: DbUnhandledRejectionNet,
): () => void {
  if (installed) return () => {};
  installed = true;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const netDeps: DbUnhandledRejectionNet = {
    ...deps,
    circuitBreaker: resolveCircuitBreaker(deps),
  };
  const onRejection = (reason: unknown) => {
    handleProcessFailure("unhandled_rejection", reason, netDeps, exit);
  };
  const onException = (error: Error) => {
    handleProcessFailure("uncaught_exception", error, netDeps, exit);
  };
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);
  return () => {
    process.off("unhandledRejection", onRejection);
    process.off("uncaughtException", onException);
    installed = false;
  };
}

export function handleProcessFailure(
  kind: "unhandled_rejection" | "uncaught_exception",
  reason: unknown,
  deps: DbUnhandledRejectionNet,
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  const record = processFailureRecord(kind, reason);
  const line = JSON.stringify({ msg: "process.failure", ...record });
  deps.logger.fatal({ ...record, op: record.op }, line);
  deps.metrics?.counter("oma_db_unhandled_rejections_total", 1, { tag: record.errorTag });
  if (isLeaseSafeFailure(reason)) return;
  // Long-lived proxy sockets can terminate after a response has resolved.
  // Keep the evidence in the fatal log, without counting toward the breaker.
  if (isFetchAbortRejection(reason)) return;

  const breaker = resolveCircuitBreaker(deps);
  const nowMs = (deps.now ?? Date.now)();
  const { tripped, count } = breaker.record(nowMs);
  if (!tripped) {
    deps.metrics?.counter("oma_process_failure_survived_total", 1, {
      tag: record.errorTag,
      kind,
    });
    return;
  }

  const tripRecord = {
    op: "process.circuit_breaker",
    kind,
    errorTag: record.errorTag,
    count,
    maxFatals: breaker.maxFatals,
    windowMs: breaker.windowMs,
  };
  deps.logger.fatal(
    tripRecord,
    JSON.stringify({ msg: "process.failure.circuit_breaker_tripped", ...tripRecord }),
  );
  deps.metrics?.counter("oma_process_failure_circuit_breaker_tripped_total", 1, {
    tag: record.errorTag,
    kind,
  });
  if (process.env.NODE_ENV === "test") return;
  exit(1);
}
