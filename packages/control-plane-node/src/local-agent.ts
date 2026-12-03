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
import type {
  EventProjectionStorePort,
  StreamFanoutPort,
  WakeSchedulerPort,
} from "@open-managed-agents/session-runtime-contract/projection";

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

export {
  createHarnessSession,
  createHarnessSlotRunner,
  holdToolCall,
  type HarnessEventLogPort,
  type HarnessHostTool,
  type HarnessSession,
  type HarnessToolApprovalPolicy,
};
