/**
 * Cloudflare `SessionDO` Background Tasks Port.
 *
 * Isolates DO SQLite persistence and alarm-driven polling for sandbox background
 * shell tasks (`watchBackgroundTask`, `pollBackgroundTasks`).
 */

import type { ProcessHandle, SandboxExecutor } from "@open-managed-agents/agent-harness";
import type { HistoryStore } from "@open-managed-agents/agent-harness";
import { logWarn, type SessionEvent } from "@open-managed-agents/shared";
import type { SessionState } from "./types";

const BG_TASK_MAX_LIFETIME_MS = 30 * 60 * 1000;

export interface SessionDoBackgroundTaskPort {
  readonly sql: SqlStorage;
  readonly state: SessionState;
  ensureSchema(): void;
  openHistory(): HistoryStore;
  getOrCreateSandbox(): Promise<SandboxExecutor>;
  schedule(delaySeconds: number, callback: "pollBackgroundTasks"): Promise<{ id?: string } | undefined>;
  broadcastEvent(event: SessionEvent): void;
  stampEventForPending(event: SessionEvent): void;
  enqueueQueueInputIfNew(event: SessionEvent): boolean;
  broadcastPendingFrame(event: SessionEvent, threadId: string): void;
  dispatchEventQueue(threadId?: string): Promise<void>;
}

/**
 * Watch a background task for completion using DO schedules so polling survives hibernation.
 */
export async function watchSessionDoBackgroundTask(
  port: SessionDoBackgroundTaskPort,
  taskId: string,
  pid: string,
  outputFile: string,
  _proc: ProcessHandle | null,
  _sandbox: SandboxExecutor,
): Promise<void> {
  port.sql.exec(
    `CREATE TABLE IF NOT EXISTS background_tasks (
        task_id TEXT PRIMARY KEY,
        pid TEXT NOT NULL,
        output_file TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now'))
      )`,
  );
  port.sql.exec(
    `INSERT OR REPLACE INTO background_tasks (task_id, pid, output_file) VALUES (?, ?, ?)`,
    taskId,
    pid,
    outputFile,
  );

  try {
    const sched = await port.schedule(3, "pollBackgroundTasks");
    const history = port.openHistory();
    history.append({ type: "span.background_task_scheduled", task_id: taskId, schedule_id: sched?.id } as any);
    port.broadcastEvent({ type: "span.background_task_scheduled", task_id: taskId, schedule_id: sched?.id } as any);
  } catch (err) {
    const history = port.openHistory();
    history.append({ type: "session.error", error: `watchBackgroundTask schedule failed: ${err}` });
    port.broadcastEvent({ type: "session.error", error: `watchBackgroundTask schedule failed: ${err}` });
  }
}

/**
 * Scheduled callback: poll all persisted background tasks for completion or lifetime timeout.
 */
export async function pollSessionDoBackgroundTasks(port: SessionDoBackgroundTaskPort): Promise<void> {
  port.ensureSchema();
  port.sql.exec(
    `CREATE TABLE IF NOT EXISTS background_tasks (
        task_id TEXT PRIMARY KEY, pid TEXT NOT NULL,
        output_file TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now'))
      )`,
  );

  const tasks = port.sql.exec(
    `SELECT task_id, pid, output_file, created_at FROM background_tasks`,
  ).toArray();

  if (!tasks.length) return;

  const sandbox = await port.getOrCreateSandbox();
  let anyPending = false;

  for (const task of tasks) {
    const { task_id, pid, output_file, created_at } = task as {
      task_id: string;
      pid: string;
      output_file: string;
      created_at: string;
    };
    try {
      const ageMs = Date.now() - Date.parse(created_at + "Z");
      const overCap = Number.isFinite(ageMs) && ageMs > BG_TASK_MAX_LIFETIME_MS;
      if (overCap) {
        let killNote = "";
        if (pid && /^\d+$/.test(pid)) {
          try {
            await sandbox.exec(`kill -9 ${pid} 2>/dev/null; true`, 5000);
          } catch (e) {
            killNote = ` (kill failed: ${(e as Error).message ?? e})`;
          }
        }
        let output = "";
        try {
          output = await sandbox.readFile(output_file);
        } catch {}
        const ageMin = Math.round(ageMs / 60000);
        const notifEvent: SessionEvent = {
          type: "user.message",
          content: [{
            type: "text",
            text: `<task_notification>\nBackground task ${task_id} exceeded the 30-minute lifetime cap and was killed${killNote}.\nRan for: ${ageMin} min\nOutput file (partial): ${output_file}\n\n${output.slice(0, 3000)}\n</task_notification>`,
          }],
        };
        port.stampEventForPending(notifEvent);
        if (port.enqueueQueueInputIfNew(notifEvent)) {
          port.broadcastPendingFrame(notifEvent, "sthr_primary");
        }
        port.sql.exec(`DELETE FROM background_tasks WHERE task_id = ?`, task_id);
        await port.dispatchEventQueue();
        continue;
      }

      let taskDone = false;
      if (!pid || pid === "undefined" || !/^\d+$/.test(pid)) {
        try {
          const content = await sandbox.readFile(output_file);
          taskDone = content != null && content.trim().length > 0;
        } catch {
          taskDone = false;
        }
      } else {
        const check = await sandbox.exec(`kill -0 ${pid} 2>/dev/null && echo running || echo done`, 5000);
        taskDone = check.includes("done");
      }
      if (!taskDone) {
        anyPending = true;
        continue;
      }

      let output = "";
      try {
        output = await sandbox.readFile(output_file);
      } catch {}

      const notifEvent: SessionEvent = {
        type: "user.message",
        content: [{
          type: "text",
          text: `<task_notification>\nBackground task ${task_id} completed.\nOutput file: ${output_file}\n\n${output.slice(0, 3000)}\n</task_notification>`,
        }],
      };
      port.stampEventForPending(notifEvent);
      if (port.enqueueQueueInputIfNew(notifEvent)) {
        port.broadcastPendingFrame(notifEvent, "sthr_primary");
      }

      port.sql.exec(`DELETE FROM background_tasks WHERE task_id = ?`, task_id);
      await port.dispatchEventQueue();
    } catch (err) {
      anyPending = true;
      logWarn(
        { op: "session_do.background_task.reap", session_id: port.state.session_id, task_id, err },
        "background task reap failed; will retry next poll",
      );
    }
  }

  if (anyPending) {
    try {
      await port.schedule(5, "pollBackgroundTasks");
    } catch (err) {
      console.error("[pollBackgroundTasks] reschedule failed:", err);
    }
  }
}
