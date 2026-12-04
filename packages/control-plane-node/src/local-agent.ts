/**
 * Local-Port OMA Harness Assembly for Standalone Local Agents & `openma-ai/pi-bot` (ADR 0018).
 *
 * Zero BoxLite, zero Docker, zero Cloudflare, zero remote control-plane server.
 * Runs the exact same OMA `PiHarness` + `buildTools` + Event-Sourced Projection Kernel
 * directly against a local workspace directory via `LocalSubprocessSandbox` and
 * optional append-only local persistence (`LocalJsonlHarnessEventLog` or SQLite).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import type { SessionEvent } from "@open-managed-agents/shared";
import type { SandboxPort } from "@open-managed-agents/sandbox";
import { LocalSubprocessSandbox } from "@open-managed-agents/sandbox/adapters/local-subprocess";
import {
  createHarnessSession,
  createHarnessSlotRunner,
  createPiModelRuntime,
  holdToolCall,
  stampEventImmediate,
  type HarnessEventLogPort,
  type HarnessHostTool,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessToolApprovalPolicy,
  type PiModelCardBinding,
  type PiModelRuntime,
  type SequencedSessionEvent,
} from "@open-managed-agents/agent-harness";
import {
  InProcessStreamFanout,
  InProcessWakeScheduler,
  type EventProjectionStorePort,
  type StreamFanoutPort,
  type WakeSchedulerPort,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  SqlSessionProjectionStore,
  sessionProjectionSchema,
} from "@open-managed-agents/managed-agents-adapters-sql";
import {
  createBetterSqlite3SqlClient,
  type SqlClient,
} from "@open-managed-agents/sql-client";

/**
 * Append-only local JSONL `HarnessEventLogPort` using only `node:fs`.
 * Gives standalone local agents durable crash/restart recovery with zero
 * external database or native addon dependencies.
 */
export class LocalJsonlHarnessEventLog implements HarnessEventLogPort {
  private readonly records: SequencedSessionEvent[] = [];
  private nextSeq = 1;

  constructor(private readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf8");
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed) as SequencedSessionEvent;
        if (typeof parsed.seq === "number" && parsed.event && typeof parsed.event === "object") {
          this.records.push(parsed);
          if (parsed.seq >= this.nextSeq) {
            this.nextSeq = parsed.seq + 1;
          }
        }
      }
    }
  }

  append(event: SessionEvent): SequencedSessionEvent {
    const stamped = stampEventImmediate(event);
    const record: SequencedSessionEvent = { seq: this.nextSeq, event: stamped };
    this.nextSeq += 1;
    this.records.push(record);
    appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    return record;
  }

  list(afterSeq?: number): SequencedSessionEvent[] {
    if (afterSeq === undefined || afterSeq <= 0) return [...this.records];
    return this.records.filter((r) => r.seq > afterSeq);
  }
}

export interface CreateLocalAgentOptions {
  /** Local workspace directory exposed to `bash` / `read` / `write` / `edit` / `glob` / `grep`. */
  cwd: string;
  /** Optional durable JSONL event log path; omit for ephemeral in-memory session (or pass custom `eventLog`). */
  stateFile?: string;
  workspaceId?: string;
  sessionId?: string;
  threadId?: string;
  system?: string;
  agent?: AgentConfig;
  /** Pass either a pre-built `PiModelRuntime` (e.g. `pi-bot` auth) or model card credentials. */
  pi?: PiModelRuntime;
  modelCard?: PiModelCardBinding;
  /** Override sandbox (e.g. `@anthropic-ai/sandbox-runtime`); defaults to `LocalSubprocessSandbox({ workdir: cwd })`. */
  sandbox?: SandboxPort;
  eventLog?: HarnessEventLogPort;
  projectionStore?: EventProjectionStorePort;
  wakeScheduler?: WakeSchedulerPort;
  streamFanout?: StreamFanoutPort;
  hostTools?: readonly HarnessHostTool[];
  approvalPolicy?: HarnessToolApprovalPolicy;
  toolsEnv?: HarnessSessionOptions["toolsEnv"];
  beforeModelRequest?: HarnessSessionOptions["beforeModelRequest"];
  defaultCommandTimeoutMs?: number;
}

export interface LocalAgentHandle {
  readonly cwd: string;
  readonly session: HarnessSession;
  readonly sandbox: SandboxPort;
  dispose(): Promise<void>;
}

/**
 * Instantiate the OMA harness directly as a standalone local coding agent.
 * Zero BoxLite, zero Docker, zero remote control-plane server.
 */
export function createLocalAgent(options: CreateLocalAgentOptions): LocalAgentHandle {
  const cwd = resolve(options.cwd);
  mkdirSync(cwd, { recursive: true });

  const pi = options.pi ?? (options.modelCard ? createPiModelRuntime(options.modelCard) : undefined);
  if (!pi) {
    throw new Error("createLocalAgent requires either `pi` (PiModelRuntime) or `modelCard` credentials.");
  }

  const sandbox = options.sandbox ?? new LocalSubprocessSandbox({
    workdir: cwd,
    defaultTimeoutMs: options.defaultCommandTimeoutMs ?? 120_000,
  });

  const eventLog = options.eventLog
    ?? (options.stateFile ? new LocalJsonlHarnessEventLog(resolve(options.stateFile)) : undefined);

  const session = createHarnessSession({
    workspaceId: options.workspaceId ?? "ws_local",
    sessionId: options.sessionId,
    threadId: options.threadId,
    agent: options.agent,
    system: options.system ?? `You are an OMA local coding agent working directly in ${cwd}.`,
    pi,
    sandbox,
    eventLog,
    projectionStore: options.projectionStore,
    wakeScheduler: options.wakeScheduler,
    streamFanout: options.streamFanout,
    hostTools: options.hostTools,
    approvalPolicy: options.approvalPolicy,
    toolsEnv: options.toolsEnv,
    beforeModelRequest: options.beforeModelRequest,
  });

  return {
    cwd,
    session,
    sandbox,
    async dispose() {
      await session.dispose();
    },
  };
}

const LOCAL_HARNESS_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS local_harness_events (
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY (workspace_id, session_id, seq)
);
`;

/**
 * SQLite-backed `HarnessEventLogPort` sharing the same `SqlClient` as
 * `SqlSessionProjectionStore`. Reads are served synchronously from an in-memory
 * mirror loaded at startup; writes are persisted sequentially in commit order
 * (`flush()` awaits all pending SQLite writes).
 */
export class LocalSqliteHarnessEventLog implements HarnessEventLogPort {
  private readonly records: SequencedSessionEvent[] = [];
  private nextSeq = 1;
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(
    private readonly sql: SqlClient,
    private readonly workspaceId: string,
    private readonly sessionId: string,
    initial: SequencedSessionEvent[],
  ) {
    this.records.push(...initial);
    for (const r of initial) {
      if (r.seq >= this.nextSeq) this.nextSeq = r.seq + 1;
    }
  }

  static async open(
    sql: SqlClient,
    scope: { workspaceId: string; sessionId: string },
  ): Promise<LocalSqliteHarnessEventLog> {
    await sql.exec(LOCAL_HARNESS_EVENTS_DDL);
    const rows = await sql
      .prepare(
        `SELECT seq, event_json FROM local_harness_events
         WHERE workspace_id = ? AND session_id = ?
         ORDER BY seq ASC`,
      )
      .bind(scope.workspaceId, scope.sessionId)
      .all<{ seq: number; event_json: string }>();
    const initial: SequencedSessionEvent[] = (rows.results ?? []).map((row) => ({
      seq: Number(row.seq),
      event: JSON.parse(row.event_json) as SessionEvent,
    }));
    return new LocalSqliteHarnessEventLog(sql, scope.workspaceId, scope.sessionId, initial);
  }

  append(event: SessionEvent): SequencedSessionEvent {
    const stamped = stampEventImmediate(event);
    const record: SequencedSessionEvent = { seq: this.nextSeq, event: stamped };
    this.nextSeq += 1;
    this.records.push(record);
    const json = JSON.stringify(record.event);
    this.writeChain = this.writeChain.then(async () => {
      await this.sql
        .prepare(
          `INSERT OR IGNORE INTO local_harness_events (workspace_id, session_id, seq, event_json)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(this.workspaceId, this.sessionId, record.seq, json)
        .run();
    });
    return record;
  }

  list(afterSeq?: number): SequencedSessionEvent[] {
    if (afterSeq === undefined || afterSeq <= 0) return [...this.records];
    return this.records.filter((r) => r.seq > afterSeq);
  }

  flush(): Promise<void> {
    return this.writeChain;
  }
}

export interface LocalSqlitePorts {
  readonly sql: SqlClient;
  readonly projectionStore: SqlSessionProjectionStore;
  readonly wakeScheduler: InProcessWakeScheduler;
  readonly streamFanout: InProcessStreamFanout;
  openEventLog(scope: { workspaceId: string; sessionId: string }): Promise<LocalSqliteHarnessEventLog>;
  close(): Promise<void>;
}

/**
 * Open a single local SQLite file implementing the complete MA Port bundle
 * (`EventProjectionStorePort` via `SqlSessionProjectionStore`, `HarnessEventLogPort`,
 * `WakeSchedulerPort`, `StreamFanoutPort`) — ideal for standalone local agents and `pi-bot`.
 */
export async function createLocalSqlitePorts(dbPath: string): Promise<LocalSqlitePorts> {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const sql = await createBetterSqlite3SqlClient(dbPath === ":memory:" ? ":memory:" : resolve(dbPath));
  await sql.exec(LOCAL_HARNESS_EVENTS_DDL);
  await sql.exec(sessionProjectionSchema);
  const projectionStore = new SqlSessionProjectionStore(sql, { dialect: "sqlite" });
  const wakeScheduler = new InProcessWakeScheduler();
  const streamFanout = new InProcessStreamFanout();
  return {
    sql,
    projectionStore,
    wakeScheduler,
    streamFanout,
    openEventLog: (scope) => LocalSqliteHarnessEventLog.open(sql, scope),
    async close() {
      await (sql as { close?: () => Promise<void> | void }).close?.();
    },
  };
}

export interface CreateLocalSqliteAgentOptions extends Omit<CreateLocalAgentOptions, "stateFile" | "eventLog" | "projectionStore"> {
  /** Path to local SQLite file (or `":memory:"`). */
  dbPath: string;
}

export interface LocalSqliteAgentHandle extends LocalAgentHandle {
  readonly ports: LocalSqlitePorts;
  readonly eventLog: LocalSqliteHarnessEventLog;
  flush(): Promise<void>;
}

/**
 * Instantiate the OMA harness as a standalone local agent backed by real local
 * SQLite (`session_thread_projection`, `session_open_calls`, `local_harness_events`)
 * and `LocalSubprocessSandbox` — zero BoxLite, zero Docker, zero remote server.
 */
export async function createLocalSqliteAgent(
  options: CreateLocalSqliteAgentOptions,
): Promise<LocalSqliteAgentHandle> {
  const workspaceId = options.workspaceId ?? "ws_local";
  const sessionId = options.sessionId ?? `sess_local_${Math.random().toString(36).slice(2, 10)}`;
  const ports = await createLocalSqlitePorts(options.dbPath);
  const eventLog = await ports.openEventLog({ workspaceId, sessionId });
  const handle = createLocalAgent({
    ...options,
    workspaceId,
    sessionId,
    eventLog,
    projectionStore: ports.projectionStore,
    wakeScheduler: options.wakeScheduler ?? ports.wakeScheduler,
    streamFanout: options.streamFanout ?? ports.streamFanout,
  });
  return {
    ...handle,
    ports,
    eventLog,
    flush: () => eventLog.flush(),
    async dispose() {
      await handle.dispose();
      await eventLog.flush();
      await ports.close();
    },
  };
}

export {
  createHarnessSession,
  createHarnessSlotRunner,
  holdToolCall,
  type HarnessEventLogPort,
  type HarnessHostTool,
  type HarnessSession,
  type HarnessToolApprovalPolicy,
};
