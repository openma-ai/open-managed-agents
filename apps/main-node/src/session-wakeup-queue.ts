// SESSION_WAKEUP_QUEUE* environment parser → SessionWakeupQueueConfig (#589).

import {
  defaultSessionWakeupQueueConfig,
  type SessionWakeupQueueConfig,
  type SessionWakeupQueueMode,
} from "@open-managed-agents/control-plane-node";

export type { SessionWakeupQueueConfig, SessionWakeupQueueMode };

type ProcessEnvironment = Readonly<Record<string, string | undefined>>;

function parsePositiveInt(
  env: ProcessEnvironment,
  key: string,
  fallback: number,
  options: { min: number; max?: number },
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  const inRange =
    value >= options.min && (options.max === undefined || value <= options.max);
  if (!Number.isFinite(value) || !Number.isInteger(value) || !inRange) {
    const range =
      options.max !== undefined
        ? ` between ${options.min} and ${options.max}`
        : ` >= ${options.min}`;
    throw new TypeError(
      `${key} must be an integer${range}; received ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

export function resolveSessionWakeupQueueConfig(
  environment: ProcessEnvironment,
): SessionWakeupQueueConfig {
  const defaults = defaultSessionWakeupQueueConfig();
  const rawMode = environment.SESSION_WAKEUP_QUEUE?.trim().toLowerCase() || defaults.mode;
  let mode: SessionWakeupQueueMode;
  if (
    rawMode === "auto"
    || rawMode === "memory"
    || rawMode === "sql"
    || rawMode === "external"
    || rawMode === "poll"
  ) {
    mode = rawMode;
  } else {
    throw new TypeError(
      `SESSION_WAKEUP_QUEUE must be "auto", "memory", "sql", "external", or "poll"; received ${JSON.stringify(environment.SESSION_WAKEUP_QUEUE)}`,
    );
  }

  return {
    mode,
    reconcileIntervalMs: parsePositiveInt(
      environment,
      "SESSION_WAKEUP_RECONCILE_INTERVAL_MS",
      defaults.reconcileIntervalMs,
      { min: 100 },
    ),
    reconcileBatchSize: parsePositiveInt(
      environment,
      "SESSION_WAKEUP_RECONCILE_BATCH_SIZE",
      defaults.reconcileBatchSize,
      { min: 1, max: 500 },
    ),
    sqlPollIntervalMs: parsePositiveInt(
      environment,
      "SESSION_WAKEUP_SQL_POLL_INTERVAL_MS",
      defaults.sqlPollIntervalMs,
      { min: 10 },
    ),
    visibilityTimeoutMs: parsePositiveInt(
      environment,
      "SESSION_WAKEUP_VISIBILITY_TIMEOUT_MS",
      defaults.visibilityTimeoutMs,
      { min: 1_000 },
    ),
    maxRetries: parsePositiveInt(
      environment,
      "SESSION_WAKEUP_MAX_RETRIES",
      defaults.maxRetries,
      { min: 1, max: 100 },
    ),
  };
}
