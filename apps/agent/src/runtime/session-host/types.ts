/**
 * Shared types, constants, and pure helpers for Cloudflare `SessionDO` ports.
 */

import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import { sessionExecutionLeaseTtlMs } from "@open-managed-agents/session-runtime";
import type { CredentialConfig, EnvironmentConfig, SessionEvent } from "@open-managed-agents/shared";
import { parseCronExpression } from "cron-schedule";
import type { ActiveOutcomeState, OutcomeEvaluationRecord } from "../outcome-supervisor";
import type { CloudflareSandboxImage } from "../sandbox";
import type { RemoteBrainLease } from "../session-do-brain-bridge";

export interface SessionInitParams {
  agent_id: string;
  environment_id: string;
  title: string;
  session_id?: string;
  tenant_id?: string;
  vault_ids?: string[];
  /**
   * Pre-fetched tenant config snapshots passed in by the main worker. Lets
   * SessionDO avoid reading CONFIG_KV with `t:tenantId:...` keys directly —
   * which is wrong when the SessionDO worker is bound to a different KV
   * namespace than the writing worker (e.g. shared sandbox-default serving
   * both prod and staging mains). Optional for backward compat: when absent,
   * SessionDO falls back to its own CONFIG_KV.
   */
  agent_snapshot?: AgentConfig;
  environment_snapshot?: EnvironmentConfig;
  /**
   * Pre-fetched credentials grouped by vault id. Mirrors what SessionDO would
   * otherwise read via `CONFIG_KV.list({ prefix: t:tenantId:cred:vaultId: })`.
   */
  vault_credentials?: Array<{ vault_id: string; credentials: CredentialConfig[] }>;
  /**
   * Generic per-event POST hooks. Each hook gets the canonical SessionEvent
   * verbatim on every broadcast. Use for provider-specific side effects
   * (Linear AgentActivity mirror, Slack thread mirror, observability
   * pipelines). SessionDO is provider-agnostic — the main worker sets
   * these up at /init based on session metadata.
   */
  event_hooks?: Array<{
    name: string;
    url: string;
    auth?: string;
  }>;
  /**
   * Pre-flight events to seed the session event stream at /init time.
   * Used by the main worker to surface warnings (e.g. failed pre-session
   * credential refreshes) the user should see in the console without
   * hard-failing session start. Each event is appended to SQLite + WS-broadcast
   * + fan-out to event_hooks, in order, before /init returns.
   */
  init_events?: SessionEvent[];
  /**
   * Operator catalog image for this session's sandbox, resolved by the main
   * worker from SANDBOX_IMAGES (`_oma.sandbox_image` alias -> container
   * binding + workdir). Absent: the default `SANDBOX` container.
   */
  sandbox_image?: CloudflareSandboxImage | null;
}

/**
 * Pending tool call data stored in session metadata so that
 * tool confirmation/custom tool result events can resume execution.
 */
export interface PendingToolCall {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  execution?: "worker" | "client";
}

export type ActiveOutcome = ActiveOutcomeState;
export type PersistedOutcomeEvaluation = OutcomeEvaluationRecord;

/**
 * Persistent session state managed in `cf_agents_state`.
 */
export interface SessionState {
  agent_id: string;
  environment_id: string;
  /** See SessionInitParams.sandbox_image. */
  sandbox_image?: CloudflareSandboxImage | null;
  session_id: string;
  tenant_id: string;
  title: string;
  status?: "idle" | "running" | "terminated";
  /** ms timestamp when /destroy ran. Replaces persistent `terminated` status. */
  terminated_at: number | null;
  input_tokens: number;
  output_tokens: number;
  thread_usage?: Record<
    string,
    {
      input_tokens: number;
      output_tokens: number;
      cache_creation_input_tokens: number;
      cache_read_input_tokens: number;
    }
  >;
  /** Session egress meter total (picodollars, integer string). */
  list_cost_pico?: string;
  vault_ids: string[];
  exhausted_at_by_lane?: Record<string, number>;
  agent_snapshot?: AgentConfig;
  environment_snapshot?: EnvironmentConfig;
  vault_credentials?: Array<{ vault_id: string; credentials: CredentialConfig[] }>;
  event_hooks?: Array<{ name: string; url: string; auth?: string }>;
  session_init_done?: boolean;
  created_at_ms?: number;
  session_alive_billed?: boolean;
  remote_brain_leases?: Record<string, RemoteBrainLease>;
}

export const INITIAL_SESSION_STATE: SessionState = {
  agent_id: "",
  environment_id: "",
  session_id: "",
  tenant_id: "default",
  title: "",
  terminated_at: null,
  input_tokens: 0,
  output_tokens: 0,
  vault_ids: [],
};

// ── Constants inherited from cf-agents v0.11.2 schema ──────────────────
export const STATE_ROW_ID = "cf_state_row_id";
export const EXECUTION_LEASE_TTL_MS = sessionExecutionLeaseTtlMs();
export const KEEP_ALIVE_INTERVAL_MS = Math.floor(EXECUTION_LEASE_TTL_MS / 3);
export const QUEUE_WAKE_DELAY_MS = 1_000;
export const ENQUEUE_WAKE_DELAY_MS = 1;
export const RECOVERY_BACKOFF_BASE_MS = 1_000;
export const RECOVERY_BACKOFF_MAX_MS = 60_000;
export const QUEUE_DRAIN_BACKOFF_BASE_MS = 1_000;
export const QUEUE_DRAIN_BACKOFF_MAX_MS = 5 * 60_000;
export const BLOCKED_QUEUE_SAFETY_WAKE_MS = 5 * 60_000;
export const INTERRUPT_GRACE_MS = 2_000;
export const HUNG_SCHEDULE_TIMEOUT_SECONDS = 30;

export type SessionScheduleType = "scheduled" | "delayed" | "cron" | "interval";

/**
 * Low-noise structured lifecycle log: one JSON line per transition (`sdo.<event>`).
 */
export function sdoLog(event: string, fields: Record<string, unknown> = {}): void {
  try {
    console.log(JSON.stringify({ msg: `sdo.${event}`, ...fields }));
  } catch {
    console.log(`{"msg":"sdo.${event}"}`);
  }
}

/** Next cron fire strictly after `nowMs`. */
export function nextCronFireSeconds(cron: string, nowMs = Date.now()): number {
  const expr = parseCronExpression(cron);
  let anchor = new Date(nowMs);
  let nextSec = Math.floor(expr.getNextDate(anchor).getTime() / 1000);
  const nowSec = Math.floor(nowMs / 1000);
  for (let guard = 0; nextSec <= nowSec && guard < 512; guard++) {
    anchor = new Date((nextSec + 1) * 1000);
    nextSec = Math.floor(expr.getNextDate(anchor).getTime() / 1000);
  }
  if (nextSec <= nowSec) {
    throw new Error(`Could not compute a future cron fire time for ${cron}`);
  }
  return nextSec;
}

/** OMA steering advertisement for built-in harnesses. */
export function agentAdvertisesSteering(agent: { metadata?: Record<string, unknown> } | null | undefined): boolean {
  return agent?.metadata?.["oma.session.steering"] === "enabled";
}
