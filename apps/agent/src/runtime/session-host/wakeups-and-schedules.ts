/**
 * Cloudflare `SessionDO` Wakeup & Durable Schedule Table Port.
 *
 * Isolates `@open-managed-agents/session-wakeup` + `CloudflareSessionWakeupScheduler`
 * and `cf_agents_schedules` SQLite CRUD + wake-time calculation behind
 * `SessionDoSchedulePort`.
 */

import { nanoid } from "nanoid";
import {
  generateEventId,
  type SessionEvent,
  type UserMessageEvent,
} from "@open-managed-agents/shared";
import {
  createSessionWakeups,
  type SessionWakeupApplication,
  type SessionWakeupDelivery,
} from "@open-managed-agents/session-wakeup";
import { CloudflareSessionWakeupScheduler } from "@open-managed-agents/session-wakeup-cloudflare";
import {
  HUNG_SCHEDULE_TIMEOUT_SECONDS,
  nextCronFireSeconds,
  type SessionScheduleType,
  type SessionState,
} from "./types";

export interface SessionDoSchedulePort {
  readonly sql: SqlStorage;
  readonly state: SessionState;
  readonly wakeupScheduler: CloudflareSessionWakeupScheduler;
  readonly wakeups: SessionWakeupApplication;
  initializeSessionState(): void;
  hasCallbackMethod(callbackName: string): boolean;
  deriveStatus(): "idle" | "running" | "terminated";
  persistAndBroadcastEvent(event: SessionEvent): void;
  ensureSchema(): void;
  stampEventForPending(event: SessionEvent): void;
  enqueueQueueInputIfNew(event: SessionEvent): boolean;
  broadcastPendingFrame(event: SessionEvent, threadId: string): void;
  dispatchEventQueue(threadId?: string): Promise<void>;
  multiplexAlarm(hint: { reason?: string; atMs?: number; backstop?: boolean }): Promise<void>;
  schedule(
    when: Date | number | string,
    callback: string,
    payload?: unknown,
  ): Promise<{ id: string; callback: string; type: SessionScheduleType; time: number; payload: unknown; cron?: string; delayInSeconds?: number }>;
  getSchedules(criteria?: { type?: string; timeRange?: { start?: Date; end?: Date } }): Array<{
    id: string;
    callback: string;
    payload: unknown;
    type: string;
    time: number;
    cron?: string;
  }>;
  cancelSchedule(id: string): Promise<boolean>;
}

export function getSessionDoWakeupScope(
  port: Pick<SessionDoSchedulePort, "state">,
): { workspaceId: string; sessionId: string } {
  return {
    workspaceId: port.state.tenant_id || "default",
    sessionId: port.state.session_id || "__legacy_uninitialized_session__",
  };
}

/** Construct the DO-local `CloudflareSessionWakeupScheduler` and `SessionWakeupApplication`. */
export function createSessionDoWakeupRuntime(port: SessionDoSchedulePort): {
  scheduler: CloudflareSessionWakeupScheduler;
  app: SessionWakeupApplication;
} {
  const scheduler = new CloudflareSessionWakeupScheduler({
    backend: {
      create: async (input) => port.schedule(input.when, input.callback, input.payload),
      list: () => port.getSchedules(),
      cancel: (input) => port.cancelSchedule(input.id),
    },
  });
  const app = createSessionWakeups({
    sessions: {
      find: async (input) => {
        const scope = getSessionDoWakeupScope(port);
        if (input.workspaceId !== scope.workspaceId || input.sessionId !== scope.sessionId) {
          return { type: "not_found" };
        }
        return {
          type: "found",
          session: {
            id: scope.sessionId,
            status: port.deriveStatus(),
          },
        };
      },
    },
    scheduler,
    events: {
      wakeupScheduled: async ({ wakeup }) => {
        port.persistAndBroadcastEvent({
          type: "span.wakeup_scheduled",
          id: wakeup.causalEventId,
          schedule_id: wakeup.id,
          fire_at: wakeup.kind === "one_shot" ? wakeup.fireAt : undefined,
          cron: wakeup.kind === "cron" ? wakeup.cron : undefined,
          kind: wakeup.kind,
        } as unknown as SessionEvent);
      },
      wakeupFired: async ({ wakeup, firedAt }) => {
        const event: UserMessageEvent = {
          type: "user.message",
          content: [{ type: "text", text: wakeup.prompt }],
          parent_event_id: wakeup.causalEventId,
          metadata: {
            harness: "schedule",
            kind: "wakeup",
            wakeup_kind: wakeup.kind,
            scheduled_at: wakeup.scheduledAt,
            fired_at: firedAt,
          },
        };
        port.ensureSchema();
        port.stampEventForPending(event);
        if (port.enqueueQueueInputIfNew(event)) {
          port.broadcastPendingFrame(event, "sthr_primary");
        }
        try {
          await port.schedule(5, "recoverEventQueue");
        } catch {}
        await port.dispatchEventQueue();
      },
    },
    clock: { now: () => new Date() },
    ids: { nextEventId: () => generateEventId() },
  });
  return { scheduler, app };
}

export async function scheduleSessionDoWakeup(
  port: SessionDoSchedulePort,
  args: {
    delay_seconds?: number;
    at?: string;
    cron?: string;
    prompt: string;
  },
): Promise<{ id: string; fire_at?: string; cron?: string; kind: "one_shot" | "cron" }> {
  const scope = getSessionDoWakeupScope(port);
  const result = await port.wakeups.schedule({
    ...scope,
    prompt: args.prompt,
    ...(args.delay_seconds !== undefined && { delaySeconds: args.delay_seconds }),
    ...(args.at !== undefined && { at: args.at }),
    ...(args.cron !== undefined && { cron: args.cron }),
  });
  if (result.type === "scheduled") {
    return {
      id: result.wakeup.id,
      fire_at: result.wakeup.kind === "one_shot" ? result.wakeup.fireAt : undefined,
      cron: result.wakeup.kind === "cron" ? result.wakeup.cron : undefined,
      kind: result.wakeup.kind,
    };
  }
  if (result.type === "terminated") {
    throw new Error("session is terminated; cannot schedule wakeup");
  }
  if (result.type === "capacity_reached") {
    throw new Error(
      `pending wakeup cap reached (${result.pending}/${result.limit}); ` +
      "call list_schedules to inspect, cancel_schedule to free a slot",
    );
  }
  if (result.type === "invalid_input") {
    if (result.path === "timing") {
      throw new Error("must provide exactly one of delay_seconds | at | cron");
    }
    if (result.path === "at") {
      throw new Error(`invalid 'at' timestamp: ${args.at ?? ""}`);
    }
    if (result.path === "prompt") throw new Error("prompt is required");
    throw new Error(result.message);
  }
  throw new Error("session is not initialized; cannot schedule wakeup");
}

export async function onSessionDoScheduledWakeup(
  port: SessionDoSchedulePort,
  payload: {
    prompt: string;
    scheduled_at: string;
    kind: "one_shot" | "cron";
    parent_event_id?: string;
  } | SessionWakeupDelivery,
): Promise<void> {
  const scope = getSessionDoWakeupScope(port);
  const wakeup: SessionWakeupDelivery = "workspaceId" in payload
    ? payload
    : {
        ...scope,
        prompt: payload.prompt,
        scheduledAt: payload.scheduled_at,
        causalEventId: payload.parent_event_id ?? generateEventId(),
        kind: payload.kind,
      };
  await port.wakeups.fire({ wakeup });
}

export async function cancelSessionDoWakeup(
  port: SessionDoSchedulePort,
  id: string,
): Promise<{ cancelled: boolean }> {
  const scope = getSessionDoWakeupScope(port);
  const result = await port.wakeups.cancel({
    ...scope,
    wakeupId: id,
  });
  return { cancelled: result.type === "cancelled" };
}

export async function cancelAllSessionDoWakeups(
  port: SessionDoSchedulePort,
): Promise<{ cancelled: number }> {
  const pending = port.getSchedules().filter(
    (record) => record.callback === "onScheduledWakeup",
  );
  let cancelled = 0;
  for (const record of pending) {
    if (await port.cancelSchedule(record.id)) cancelled += 1;
  }
  return { cancelled };
}

export function listSessionDoWakeups(
  port: SessionDoSchedulePort,
): Array<{
  id: string;
  fire_at?: string;
  cron?: string;
  prompt: string;
  kind: "one_shot" | "cron";
}> {
  return port.wakeupScheduler.listNow(getSessionDoWakeupScope(port)).map((wakeup) => ({
    id: wakeup.id,
    fire_at: wakeup.kind === "one_shot" ? wakeup.fireAt : undefined,
    cron: wakeup.kind === "cron" ? wakeup.cron : undefined,
    prompt: wakeup.prompt,
    kind: wakeup.kind,
  }));
}

export async function scheduleSessionDoMethod<T = unknown>(
  port: SessionDoSchedulePort,
  when: Date | number | string,
  callback: string,
  payload?: T,
): Promise<{ id: string; callback: string; type: SessionScheduleType; time: number; payload: T; cron?: string; delayInSeconds?: number }> {
  port.initializeSessionState();
  const callbackName = String(callback);
  if (!port.hasCallbackMethod(callbackName)) {
    throw new Error(`this.${callbackName} is not a function`);
  }
  const payloadJson = JSON.stringify(payload);
  const id = nanoid(9);

  let type: SessionScheduleType;
  let timestamp: number;
  let cron: string | undefined;
  let delayInSeconds: number | undefined;
  if (when instanceof Date) {
    type = "scheduled";
    timestamp = Math.floor(when.getTime() / 1000);
    port.sql.exec(
      `INSERT OR REPLACE INTO cf_agents_schedules (id, callback, payload, type, time) VALUES (?, ?, ?, 'scheduled', ?)`,
      id, callbackName, payloadJson, timestamp,
    );
  } else if (typeof when === "number") {
    type = "delayed";
    delayInSeconds = when;
    timestamp = Math.floor(Date.now() / 1000) + when;
    port.sql.exec(
      `INSERT OR REPLACE INTO cf_agents_schedules (id, callback, payload, type, delayInSeconds, time) VALUES (?, ?, ?, 'delayed', ?, ?)`,
      id, callbackName, payloadJson, when, timestamp,
    );
  } else if (typeof when === "string") {
    type = "cron";
    cron = when;
    timestamp = nextCronFireSeconds(when);
    port.sql.exec(
      `INSERT OR REPLACE INTO cf_agents_schedules (id, callback, payload, type, cron, time) VALUES (?, ?, ?, 'cron', ?, ?)`,
      id, callbackName, payloadJson, when, timestamp,
    );
  } else {
    throw new Error(`Invalid schedule type: ${JSON.stringify(when)}(${typeof when}) for ${callbackName}`);
  }

  await port.multiplexAlarm({ reason: "schedule" });
  return { id, callback: callbackName, type, time: timestamp, payload: payload as T, cron, delayInSeconds };
}

export async function scheduleEverySessionDoMethod<T = unknown>(
  port: SessionDoSchedulePort,
  intervalSeconds: number,
  callback: string,
  payload?: T,
): Promise<{ id: string; callback: string; type: "interval"; intervalSeconds: number; time: number }> {
  if (typeof intervalSeconds !== "number" || intervalSeconds <= 0) {
    throw new Error("intervalSeconds must be a positive number");
  }
  port.initializeSessionState();
  const callbackName = String(callback);
  if (!port.hasCallbackMethod(callbackName)) {
    throw new Error(`this.${callbackName} is not a function`);
  }
  const payloadJson = JSON.stringify(payload);
  const existing = port.sql
    .exec<{ id: string; intervalSeconds: number; time: number }>(
      `SELECT id, intervalSeconds, time FROM cf_agents_schedules WHERE type = 'interval' AND callback = ? AND intervalSeconds = ? AND payload IS ? LIMIT 1`,
      callbackName, intervalSeconds, payloadJson,
    )
    .toArray();
  if (existing.length > 0) {
    const row = existing[0];
    return { id: row.id, callback: callbackName, type: "interval", intervalSeconds: row.intervalSeconds, time: row.time };
  }
  const id = nanoid(9);
  const timestamp = Math.floor(Date.now() / 1000) + intervalSeconds;
  port.sql.exec(
    `INSERT OR REPLACE INTO cf_agents_schedules (id, callback, payload, type, intervalSeconds, time, running) VALUES (?, ?, ?, 'interval', ?, ?, 0)`,
    id, callbackName, payloadJson, intervalSeconds, timestamp,
  );
  await port.multiplexAlarm({ reason: "schedule_interval" });
  return { id, callback: callbackName, type: "interval", intervalSeconds, time: timestamp };
}

export function safeParseSchedulePayload(s: string | null | undefined): unknown {
  if (!s) return undefined;
  try { return JSON.parse(s); } catch { return undefined; }
}

export function getSessionDoSchedule<T = unknown>(
  port: SessionDoSchedulePort,
  id: string,
): { id: string; callback: string; payload: T; type: string; time: number; cron?: string } | undefined {
  port.initializeSessionState();
  const row = port.sql
    .exec<{ id: string; callback: string; payload: string; type: string; time: number; cron: string | null }>(
      `SELECT id, callback, payload, type, time, cron FROM cf_agents_schedules WHERE id = ? LIMIT 1`,
      id,
    )
    .toArray()[0];
  if (!row) return undefined;
  return {
    id: row.id,
    callback: row.callback,
    payload: safeParseSchedulePayload(row.payload) as T,
    type: row.type,
    time: row.time,
    cron: row.cron ?? undefined,
  };
}

export function getSessionDoSchedules(
  port: SessionDoSchedulePort,
  criteria: { type?: string; timeRange?: { start?: Date; end?: Date } } = {},
): Array<{
  id: string;
  callback: string;
  payload: unknown;
  type: string;
  time: number;
  cron?: string;
}> {
  let query = "SELECT id, callback, payload, type, time, cron FROM cf_agents_schedules WHERE 1=1";
  port.initializeSessionState();
  const params: Array<string | number> = [];
  if (criteria.type) { query += " AND type = ?"; params.push(criteria.type); }
  if (criteria.timeRange) {
    const start = criteria.timeRange.start ?? new Date(0);
    const end = criteria.timeRange.end ?? new Date(8.64e15);
    query += " AND time >= ? AND time <= ?";
    params.push(Math.floor(start.getTime() / 1000), Math.floor(end.getTime() / 1000));
  }
  return port.sql
    .exec<{ id: string; callback: string; payload: string; type: string; time: number; cron: string | null }>(query, ...params)
    .toArray()
    .map((row) => ({
      id: row.id,
      callback: row.callback,
      payload: safeParseSchedulePayload(row.payload),
      type: row.type,
      time: row.time,
      cron: row.cron ?? undefined,
    }));
}

export async function cancelSessionDoSchedule(
  port: SessionDoSchedulePort,
  id: string,
): Promise<boolean> {
  port.initializeSessionState();
  const before = port.sql
    .exec<{ id: string }>(`SELECT id FROM cf_agents_schedules WHERE id = ? LIMIT 1`, id)
    .toArray();
  if (before.length === 0) return false;
  port.sql.exec(`DELETE FROM cf_agents_schedules WHERE id = ?`, id);
  await port.multiplexAlarm({ reason: "schedule_cancelled" });
  return true;
}

export function nextSessionDoScheduleWakeMs(
  port: SessionDoSchedulePort,
  nowMs: number,
): number | null {
  try {
    const hungCutoffSec = Math.floor(nowMs / 1000) - HUNG_SCHEDULE_TIMEOUT_SECONDS;
    const readyRows = port.sql
      .exec<{ time: number }>(
        `SELECT time FROM cf_agents_schedules WHERE type != 'interval' OR running = 0 OR coalesce(execution_started_at, 0) <= ? ORDER BY time ASC LIMIT 1`,
        hungCutoffSec,
      )
      .toArray();
    const recoveringRows = port.sql
      .exec<{ execution_started_at: number | null }>(
        `SELECT execution_started_at FROM cf_agents_schedules WHERE type = 'interval' AND running = 1 AND coalesce(execution_started_at, 0) > ? ORDER BY execution_started_at ASC LIMIT 1`,
        hungCutoffSec,
      )
      .toArray();
    let nextMs: number | null = null;
    if (readyRows.length > 0) nextMs = Math.max(readyRows[0].time * 1000, nowMs + 1);
    if (recoveringRows.length > 0 && recoveringRows[0].execution_started_at !== null) {
      const recoveryMs = (recoveringRows[0].execution_started_at + HUNG_SCHEDULE_TIMEOUT_SECONDS) * 1000;
      nextMs = nextMs === null ? recoveryMs : Math.min(nextMs, recoveryMs);
    }
    return nextMs;
  } catch {
    return null;
  }
}
