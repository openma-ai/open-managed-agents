/**
 * Cloudflare `SessionDO` Config Resolution, Event Broadcast, Billing/Budget & Model Port.
 *
 * Isolates tenant-scoped config/credential lookups, model card resolution,
 * WebSocket spec-vs-extension fanout, D1 runtime projection chaining, usage &
 * budget gating, terminal lifecycle emission, and unified `RuntimeAdapter`
 * construction behind `SessionDoConfigEventsPort`.
 */

import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import {
  assertRuntimeAgentSnapshot,
  bindStoredModelCardCredentials,
  createPiModelRuntime,
  resolveThreadAgentSnapshot,
  toAiSdkLanguageModel,
  type FileResolver,
  type HistoryStore,
  type ResolvedModelCardCredentials,
} from "@open-managed-agents/agent-harness";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import { isSpecEvent } from "@open-managed-agents/api-types";
import type { SessionBudgetGate } from "@open-managed-agents/domain/sessions";
import type { EventLogRepo, QueueInputRow, StreamRepo } from "@open-managed-agents/event-log";
import { CfDoEventLog } from "@open-managed-agents/event-log/cf-do";
import {
  activeModelCardPricing,
  openSessionBudgetGate,
  type SessionUsageReport,
} from "@open-managed-agents/managed-agents-application";
import { encodeRuntimeHistoryEvent, encodeRuntimeSessionEvent } from "@open-managed-agents/managed-agents-adapters-runtime";
import { resolveWorkspaceModelCredentials } from "@open-managed-agents/model-cards-store";
import { toEnvironmentConfig } from "@open-managed-agents/environments-store";
import { buildCfTenantDbProvider, getCfServicesForTenant } from "@open-managed-agents/services";
import { RuntimeAdapterImpl, type RuntimeAdapter } from "@open-managed-agents/session-runtime";
import { consumeSessionInputs, type SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import { SqlSessionExecutionContextSource } from "@open-managed-agents/session-runtime-sql/context";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import {
  fileR2Key,
  generateEventId,
  logWarn,
  type CredentialConfig,
  type Env,
  type EnvironmentConfig,
  type MonotonicClock,
  type SessionEvent,
  type SystemUserMessagePendingEvent,
} from "@open-managed-agents/shared";
import type { LanguageModel } from "ai";
import { hasActiveRemoteBrainLease } from "../session-do-brain-bridge";
import { createSessionDoStreamMethods, type TransientDeltaStreamSink } from "../session-do-control-plane";
import type { SqliteHistory } from "../sqlite-history";
import { sdoLog, type SessionState } from "./types";

export interface SessionDoConfigEventsPort {
  readonly env: Env;
  readonly sql: SqlStorage;
  readonly state: SessionState;
  readonly rawState: SessionState | undefined;
  readonly processedClock: MonotonicClock;
  readonly threads: Map<string, { agentId: string; agentConfig: AgentConfig }>;
  readonly executionFences: Map<string, SessionExecutionFence>;
  readonly activeTurnIds: Set<string>;
  readonly executionActiveLanes: Set<string>;
  readonly threadAbortControllers: Map<string, AbortController>;
  readonly broadcastedMessageIds: Set<string>;
  readonly modelRequestStartedAt: Map<string, number>;
  readonly streams: StreamRepo | null;
  managedProjectionChain: Promise<void>;
  hookChain: Promise<unknown>;
  activeBudgetGate: SessionBudgetGate | null;
  runtimeAdapter: RuntimeAdapter | null;
  initializeSessionState(): void;
  setState(next: SessionState): void;
  ensureSchema(): void;
  openHistory(): SqliteHistory;
  getWebSockets(tag?: string): WebSocket[];
  isExecutionFenceCurrent(fence: SessionExecutionFence): boolean;
  executionFenceForEvent(event: SessionEvent): SessionExecutionFence | undefined;
  guardHistoryForExecution(history: HistoryStore, fence?: SessionExecutionFence): HistoryStore;
  queueRowForEvent(eventId: string): QueueInputRow | null;
  armLeaseWake(reason?: string): Promise<void>;
  cancelSessionTools(): Promise<void>;
  getAgentConfig(agentId: string): Promise<AgentConfig | null>;
  getRuntimeAdapter(): RuntimeAdapter;
  broadcastEvent(event: SessionEvent, explicitFence?: SessionExecutionFence): void;
  projectManagedRuntimeEvent(event: SessionEvent, executionFence?: SessionExecutionFence): void;
  fanOutToHooks(event: SessionEvent): void;
  resolveModelCardCredentials(handle: string): Promise<ResolvedModelCardCredentials>;
}

/** Build a tenant-scoped KV key (`t:<tenantId>:<parts...>`). */
export function sessionDoTenantKey(port: SessionDoConfigEventsPort, ...parts: string[]): string {
  return `t:${port.state.tenant_id}:${parts.join(":")}`;
}

export async function getSessionDoAgentConfig(
  port: SessionDoConfigEventsPort,
  agentId: string,
): Promise<AgentConfig | null> {
  if (
    agentId === port.state.agent_id &&
    port.state.session_id &&
    port.state.tenant_id
  ) {
    let reloadedSnapshot: unknown;
    try {
      const services = await getCfServicesForTenant(port.env, port.state.tenant_id);
      const session = await services.sessions.get({
        tenantId: port.state.tenant_id,
        sessionId: port.state.session_id,
      });
      reloadedSnapshot = session?.agent_snapshot;
    } catch (err) {
      logWarn(
        { op: "session_do.agent_snapshot_reload", session_id: port.state.session_id, err },
        "failed to reload agent snapshot; using the DO copy",
      );
    }
    if (reloadedSnapshot != null) {
      assertRuntimeAgentSnapshot(reloadedSnapshot);
      if (JSON.stringify(port.state.agent_snapshot) !== JSON.stringify(reloadedSnapshot)) {
        port.setState({ ...port.state, agent_snapshot: reloadedSnapshot });
      }
      return reloadedSnapshot;
    }
  }
  if (port.state.agent_snapshot && agentId === port.state.agent_id) {
    assertRuntimeAgentSnapshot(port.state.agent_snapshot);
    return port.state.agent_snapshot;
  }
  return null;
}

export async function getSessionDoThreadAgentConfig(
  port: SessionDoConfigEventsPort,
  threadId: string,
): Promise<AgentConfig | null> {
  if (threadId === "sthr_primary") return port.getAgentConfig(port.state.agent_id);
  const cached = port.threads.get(threadId)?.agentConfig;
  if (cached) {
    assertRuntimeAgentSnapshot(cached);
    return cached;
  }
  const row = [...port.sql.exec<{ agent_id: string }>(
    "SELECT agent_id FROM threads WHERE id = ? LIMIT 1", threadId,
  )][0];
  if (!row || !port.state.agent_snapshot) throw new Error("Pinned child lane snapshot is unavailable");
  const agent = resolveThreadAgentSnapshot(port.state.agent_snapshot, row.agent_id);
  port.threads.set(threadId, { agentId: row.agent_id, agentConfig: agent });
  return agent;
}

export async function getSessionDoEnvConfig(
  port: SessionDoConfigEventsPort,
  envId: string,
): Promise<EnvironmentConfig | null> {
  if (port.state.environment_snapshot && envId === port.state.environment_id) {
    return port.state.environment_snapshot;
  }
  const services = await getCfServicesForTenant(port.env, port.state.tenant_id);
  const row = await services.environments.get({
    tenantId: port.state.tenant_id,
    environmentId: envId,
  });
  return row ? toEnvironmentConfig(row) : null;
}

export async function getSessionDoVaultCredentials(
  port: SessionDoConfigEventsPort,
  vaultIds: string[],
): Promise<CredentialConfig[]> {
  const fromSnapshot = port.state.vault_credentials;
  if (fromSnapshot) {
    const snapshotMap = new Map(fromSnapshot.map((v) => [v.vault_id, v.credentials]));
    const out: CredentialConfig[] = [];
    for (const vaultId of vaultIds) {
      const creds = snapshotMap.get(vaultId);
      if (creds) out.push(...creds);
    }
    return out;
  }
  const out: CredentialConfig[] = [];
  for (const vaultId of vaultIds) {
    const credList = await port.env.CONFIG_KV.list({ prefix: sessionDoTenantKey(port, "cred", vaultId) + ":" });
    for (const k of credList.keys) {
      const credData = await port.env.CONFIG_KV.get(k.name);
      if (!credData) continue;
      try {
        out.push(JSON.parse(credData) as CredentialConfig);
      } catch (err) {
        logWarn(
          { op: "session_do.vault_cred_parse", session_id: port.state.session_id, vault_id: vaultId, kv_key: k.name, err },
          "skipping malformed credential entry",
        );
      }
    }
  }
  return out;
}

export function logSessionDoModelRequestSpan(
  port: SessionDoConfigEventsPort,
  event: SessionEvent,
): void {
  const e = event as unknown as Record<string, unknown>;
  if (e.type === "span.model_request_start") {
    const eventId = typeof e.id === "string" ? e.id : undefined;
    if (!eventId) return;
    if (port.modelRequestStartedAt.size >= 512) {
      const oldest = port.modelRequestStartedAt.keys().next().value;
      if (typeof oldest === "string") port.modelRequestStartedAt.delete(oldest);
    }
    port.modelRequestStartedAt.set(eventId, Date.now());
    sdoLog("model_request.start", {
      session_id: port.rawState?.session_id,
      event_id: eventId,
      model: typeof e.model === "string" ? e.model : undefined,
    });
    return;
  }
  if (e.type !== "span.model_request_end") return;
  const startId = typeof e.model_request_start_id === "string"
    ? e.model_request_start_id
    : undefined;
  const startedAt = startId === undefined ? undefined : port.modelRequestStartedAt.get(startId);
  if (startId !== undefined) port.modelRequestStartedAt.delete(startId);
  const finishReason = typeof e.finish_reason === "string" ? e.finish_reason : undefined;
  const isAbort = finishReason === "aborted";
  sdoLog(isAbort ? "model_request.abort" : "model_request.end", {
    session_id: port.rawState?.session_id,
    event_id: startId,
    model: typeof e.model === "string" ? e.model : undefined,
    duration_ms: startedAt === undefined ? undefined : Date.now() - startedAt,
    finish_reason: finishReason,
    is_error: e.is_error === true,
  });
}

export function buildSessionDoStreamRuntimeMethods(
  port: SessionDoConfigEventsPort,
  threadId?: string,
  executionFence?: SessionExecutionFence,
): TransientDeltaStreamSink {
  return createSessionDoStreamMethods(
    {
      isExecutionFenceCurrent: (fence) => port.isExecutionFenceCurrent(fence),
      ensureStreams: () => {
        if (!port.streams) port.ensureSchema();
        return port.streams!;
      },
      broadcastEvent: (event, fence) => port.broadcastEvent(event, fence),
      fanOutToHooks: (event) => port.fanOutToHooks(event),
      hasBroadcastedMessage: (id) => port.broadcastedMessageIds.has(id),
      markBroadcastedMessage: (id) => { port.broadcastedMessageIds.add(id); },
      appendAbortedPartial: (event, fence) => {
        port.guardHistoryForExecution(port.openHistory(), fence).append(event);
      },
    },
    threadId,
    executionFence,
  );
}

export function buildSessionDoFileFetcher(
  port: SessionDoConfigEventsPort,
  tenantId: string | undefined,
): FileResolver | undefined {
  if (!tenantId || !port.env.FILES_BUCKET) return undefined;
  const tenant = tenantId;
  const bucket = port.env.FILES_BUCKET;
  return async (fileId: string) => {
    try {
      const services = await getCfServicesForTenant(port.env, tenant);
      const meta = await services.files.get({ tenantId: tenant, fileId });
      if (!meta) return null;
      const obj = await bucket.get(meta.r2_key || fileR2Key(tenant, fileId));
      if (!obj) return null;
      const buf = await obj.arrayBuffer();
      return {
        bytes: new Uint8Array(buf),
        mediaType: meta.media_type,
        filename: meta.filename,
      };
    } catch {
      return null;
    }
  };
}

export function getSessionDoRuntimeAdapter(port: SessionDoConfigEventsPort): RuntimeAdapter {
  if (port.runtimeAdapter) return port.runtimeAdapter;
  if (!port.rawState) {
    throw new Error("runtimeAdapter accessed before state loaded");
  }
  const tenantId = port.rawState.tenant_id;
  const provider = buildCfTenantDbProvider(port.env);
  const db = (port.env as unknown as { MAIN_DB?: D1Database }).MAIN_DB;
  if (!db) {
    throw new Error(
      "runtimeAdapter: env.MAIN_DB binding missing — required for unified sessions table writes",
    );
  }
  const sql = new CfD1SqlClient(db);
  if (!port.streams) port.ensureSchema();
  const eventLog: EventLogRepo = new CfDoEventLog(
    port.sql,
    (e) => {
      const ev = e as SessionEvent & { id?: string; processed_at?: string };
      if (!ev.id) ev.id = `sevt_${generateEventId()}`;
      if (!ev.processed_at) ev.processed_at = port.processedClock.nowIso();
    },
    port.env.MEMORY_BUCKET ?? null,
    `t/${tenantId}/sessions/${port.rawState.session_id}/events/`,
  );
  const streams = port.streams!;
  port.runtimeAdapter = new RuntimeAdapterImpl({
    sql,
    eventLog,
    streams,
    onTurnInFlight: (_sessionId, turnId) => {
      void port.armLeaseWake();
      port.activeTurnIds.add(turnId);
    },
    onTurnEnded: (_sessionId, turnId) => {
      port.activeTurnIds.delete(turnId);
    },
  });
  void provider;
  return port.runtimeAdapter;
}

function socketsForSessionDoEvent(port: SessionDoConfigEventsPort, event: SessionEvent): WebSocket[] {
  const isQueueLifecycle =
    event.type === "system.user_message_cancelled" ||
    (event.type as string) === "system.user_message_steered";
  return isSpecEvent(event.type)
    ? port.getWebSockets()
    : isQueueLifecycle
      ? [...new Set([
          ...port.getWebSockets("chunks"),
          ...port.getWebSockets("queue_lifecycle"),
        ])]
      : port.getWebSockets("chunks");
}

export function broadcastSessionDoEventIgnoringExecutionFence(
  port: SessionDoConfigEventsPort,
  event: SessionEvent,
): void {
  const data = JSON.stringify(event);
  for (const ws of socketsForSessionDoEvent(port, event)) {
    try { ws.send(data); } catch { /* closed */ }
  }
  port.projectManagedRuntimeEvent(event, undefined);
}

export function broadcastSessionDoEvent(
  port: SessionDoConfigEventsPort,
  event: SessionEvent,
  explicitFence?: SessionExecutionFence,
): void {
  const executionFence = explicitFence ?? port.executionFenceForEvent(event);
  if (executionFence !== undefined && !port.isExecutionFenceCurrent(executionFence)) {
    return;
  }
  logSessionDoModelRequestSpan(port, event);
  const data = JSON.stringify(event);
  for (const ws of socketsForSessionDoEvent(port, event)) {
    try { ws.send(data); } catch { /* Connection already closed */ }
  }
  port.projectManagedRuntimeEvent(event, executionFence);
}

export function projectSessionDoManagedRuntimeEvent(
  port: SessionDoConfigEventsPort,
  event: SessionEvent,
  executionFence?: SessionExecutionFence,
): void {
  const binding = port.env.MAIN_MCP;
  const workspaceId = port.rawState?.tenant_id;
  const sessionId = port.rawState?.session_id;
  if (!binding || !workspaceId || !sessionId) return;
  const eventDocument = JSON.stringify(event);
  port.managedProjectionChain = port.managedProjectionChain
    .then(async () => {
      if (executionFence && !port.isExecutionFenceCurrent(executionFence)) return;
      const result = await binding.managedSessionEventProduced({
        workspaceId,
        sessionId,
        event: eventDocument,
        ...(executionFence !== undefined && { executionFence }),
      });
      if (result.type === "version_conflict") {
        throw new Error("managed session projection revision conflict");
      }
    })
    .catch((err) => {
      console.warn(
        `[session_do] managed runtime event projection failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

export async function consumeSessionDoAcceptedInputs(
  port: SessionDoConfigEventsPort,
  inputs: readonly { id: string }[],
  consumingExecutionId: string,
  processedAt: string,
): Promise<Set<string>> {
  const broadcastIds = new Set<string>();
  const binding = port.env.MAIN_MCP;
  const workspaceId = port.rawState?.tenant_id;
  const sessionId = port.rawState?.session_id;
  if (!binding?.managedSessionEventsMarkProcessed || !workspaceId || !sessionId) return broadcastIds;
  await port.managedProjectionChain;
  await consumeSessionInputs({
    markProcessed: async (command) => {
      const result = await binding.managedSessionEventsMarkProcessed(command);
      if (result.type !== "marked") throw new Error("Session input consumption failed");
      return result.events;
    },
  }, { workspaceId, sessionId, inputs, consumingExecutionId, processedAt }, (events) => {
    for (const event of events) {
      const wireEvent = encodeRuntimeSessionEvent(event as never);
      port.broadcastEvent(wireEvent as SessionEvent);
      if ("id" in wireEvent && typeof wireEvent.id === "string") broadcastIds.add(wireEvent.id);
    }
  });
  return broadcastIds;
}

export function markSessionDoAcceptedEventsProcessed(
  port: SessionDoConfigEventsPort,
  eventIds: string[],
  processedAt: string,
): void {
  const binding = port.env.MAIN_MCP;
  const workspaceId = port.rawState?.tenant_id;
  const sessionId = port.rawState?.session_id;
  if (!binding?.managedSessionEventsMarkProcessed || !workspaceId || !sessionId) return;
  const ids = [...new Set(eventIds.filter((id) => id.length > 0))];
  if (ids.length === 0) return;
  port.managedProjectionChain = port.managedProjectionChain
    .then(async () => {
      await binding.managedSessionEventsMarkProcessed!({
        workspaceId,
        sessionId,
        eventIds: ids,
        processedAt,
      });
    })
    .catch((err) => {
      console.warn(
        `[session_do] markAcceptedEventsProcessed failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

export function stampSessionDoEventForPending(event: SessionEvent): void {
  const e = event as SessionEvent & { id?: string; processed_at?: string };
  if (!e.id) {
    e.id = `sevt_${generateEventId()}`;
  }
  delete e.processed_at;
}

export function broadcastSessionDoPendingFrame(
  port: SessionDoConfigEventsPort,
  event: SessionEvent,
  threadId: string,
): void {
  const eventId = (event as unknown as { id?: string }).id ?? "";
  const row = port.queueRowForEvent(eventId);
  port.broadcastEvent({
    type: "system.user_message_pending",
    event_id: eventId,
    pending_seq: row?.seq ?? 0,
    enqueued_at: row?.enqueued_at ?? Date.now(),
    session_thread_id: threadId,
    event,
  } as SystemUserMessagePendingEvent);
}

export function publishSessionDoUsage(
  port: SessionDoConfigEventsPort,
  report: SessionUsageReport,
  history: HistoryStore,
  executionFence: SessionExecutionFence | undefined,
  threadId?: string,
): void {
  const encoded = encodeRuntimeHistoryEvent(report as never) as unknown as SessionEvent;
  const event = threadId === undefined ? encoded : { ...encoded, session_thread_id: threadId } as SessionEvent;
  history.append(event);
  port.broadcastEvent(event, executionFence);
}

export function persistAndBroadcastSessionDoEvent(
  port: SessionDoConfigEventsPort,
  event: SessionEvent,
  laneId?: string,
  executionFence?: SessionExecutionFence,
): void {
  const fence = executionFence ?? (laneId ? port.executionFences.get(laneId) : undefined);
  if (fence !== undefined && !port.isExecutionFenceCurrent(fence)) {
    return;
  }
  try {
    const history = port.openHistory();
    history.append(event);
  } catch (err) {
    console.warn(`[persistAndBroadcastEvent] history.append failed: ${(err as Error).message}`);
  }
  port.broadcastEvent(event, fence);
  port.fanOutToHooks(event);
}

export function fanOutSessionDoEventToHooks(
  port: SessionDoConfigEventsPort,
  event: SessionEvent,
): void {
  const hooks = port.state.event_hooks;
  if (!hooks?.length) return;
  const body = JSON.stringify(event);
  port.hookChain = port.hookChain
    .then(() =>
      Promise.all(
        hooks.map((hook) => {
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (hook.auth) headers["x-internal-secret"] = hook.auth;
          return fetch(hook.url, { method: "POST", headers, body }).catch((err) => {
            console.warn(
              `[event-hook ${hook.name}] post failed: ${(err as Error).message}`,
            );
          });
        }),
      ),
    )
    .catch(() => {
      // chain swallows errors so a single bad hook can't break later events.
    });
}

export async function resolveSessionDoModelCardCredentials(
  port: SessionDoConfigEventsPort,
  handle: string,
): Promise<ResolvedModelCardCredentials> {
  const tenantId = port.state.tenant_id;
  const services = await getCfServicesForTenant(port.env, tenantId);
  const card = await resolveWorkspaceModelCredentials(services.modelCards, tenantId, handle);
  console.log(`[model-card] resolved from D1: id=${card.cardId} model_id=${handle} model=${card.wireModel} baseURL=${card.baseURL ?? "(default)"} provider=${card.provider}`);
  return bindStoredModelCardCredentials(card);
}

export async function resolveSessionDoBudgetGate(
  port: SessionDoConfigEventsPort,
  handle: string,
): Promise<SessionBudgetGate | null> {
  port.activeBudgetGate = null;
  if (!port.env.MAIN_DB || !port.state.tenant_id || !port.state.session_id) return null;
  try {
    const db = await buildCfTenantDbProvider(port.env).resolve(port.state.tenant_id);
    const context = await new SqlSessionExecutionContextSource(new CfD1SqlClient(db)).find({
      workspaceId: port.state.tenant_id,
      sessionId: port.state.session_id,
    });
    if (!context) return null;
    const tenantId = port.state.tenant_id;
    const gate = await openSessionBudgetGate({
      session: context.session,
      pricing: async () => {
        const services = await getCfServicesForTenant(port.env, tenantId);
        const card = await services.modelCards.findByModelId({ tenantId, modelId: handle });
        return activeModelCardPricing(card);
      },
      store: {
        load: (): string | null => port.state.list_cost_pico ?? null,
        save: (list_cost_pico: string): void => {
          port.setState({ ...port.state, list_cost_pico });
        },
      },
    });
    port.activeBudgetGate = gate;
    return gate;
  } catch (err) {
    logWarn(
      { op: "session_do.budget_gate", session_id: port.state.session_id, err },
      "budget gate unavailable; turn runs without budget enforcement",
    );
    return null;
  }
}

export function getSessionDoAgentModelHandle(
  port: SessionDoConfigEventsPort,
  agent: AgentConfig,
): string {
  const handle = typeof agent.model === "string" ? agent.model : agent.model?.id;
  return handle || port.env.ANTHROPIC_MODEL || "claude-sonnet-4-6";
}

export async function resolveSessionDoAuxModel(
  port: SessionDoConfigEventsPort,
  agent: AgentConfig,
): Promise<{
  model: LanguageModel;
  modelInfo: { model_id: string };
  providerOptions?: SharedV3ProviderOptions;
} | null> {
  if (!agent.aux_model) return null;
  const handle = typeof agent.aux_model === "string" ? agent.aux_model : agent.aux_model.id;
  const creds = await port.resolveModelCardCredentials(handle);
  const model = toAiSdkLanguageModel(createPiModelRuntime({
    model: creds.model,
    apiKey: creds.apiKey,
    provider: creds.provider,
    baseURL: creds.baseURL,
    customHeaders: creds.customHeaders,
    piConfig: creds.piConfig,
    providerOptions:
      typeof agent.aux_model !== "string" &&
      agent.aux_model.provider_options?.pi &&
      typeof agent.aux_model.provider_options.pi === "object" &&
      !Array.isArray(agent.aux_model.provider_options.pi)
        ? agent.aux_model.provider_options.pi as Record<string, unknown>
        : undefined,
    speed: typeof agent.aux_model === "string" ? undefined : agent.aux_model.speed,
  }));
  return {
    model,
    modelInfo: { model_id: handle },
    ...(typeof agent.aux_model !== "string" &&
      agent.aux_model.provider_options !== undefined && {
        providerOptions: agent.aux_model.provider_options as SharedV3ProviderOptions,
      }),
  };
}

export function describeSessionDoError(err: unknown): string {
  if (err instanceof Error) {
    if (err.message) return err.message;
    const parts: string[] = [err.name || "Error"];
    if ("cause" in err && err.cause) parts.push(`cause: ${String(err.cause)}`);
    if ("status" in err) parts.push(`status: ${(err as Record<string, unknown>).status}`);
    if ("statusCode" in err) parts.push(`statusCode: ${(err as Record<string, unknown>).statusCode}`);
    if ("url" in err) parts.push(`url: ${(err as Record<string, unknown>).url}`);
    return parts.join(", ");
  }
  return String(err) || "Unknown error";
}

export function deriveSessionDoStatus(port: SessionDoConfigEventsPort): "idle" | "running" | "terminated" {
  port.initializeSessionState();
  if (port.rawState?.terminated_at != null || port.rawState?.status === "terminated") {
    return "terminated";
  }
  return port.activeTurnIds.size > 0 || port.executionActiveLanes.size > 0 || hasActiveRemoteBrainLease(port.rawState?.remote_brain_leases)
    ? "running"
    : "idle";
}

export function terminateSessionDo(port: SessionDoConfigEventsPort, reason: string): void {
  if (port.rawState?.terminated_at != null) return;
  port.setState({
    ...port.state,
    terminated_at: Date.now(),
    ...(port.state.remote_brain_leases ? { remote_brain_leases: undefined } : {}),
  });
  for (const ctrl of port.threadAbortControllers.values()) {
    ctrl.abort();
  }
  port.threadAbortControllers.clear();
  void port.cancelSessionTools().catch(() => undefined);
  void recordSessionDoAliveOnTerminate(port);
  const event: SessionEvent = {
    type: "session.status_terminated",
    reason,
  };
  const history = port.openHistory();
  history.append(event);
  port.broadcastEvent(event);

  const sessionId = port.state.session_id;
  if (sessionId) {
    port.getRuntimeAdapter()
      .terminate(sessionId, reason)
      .catch((err) => {
        console.warn(
          `[session_do] terminate writeback to D1 failed: ${(err as Error).message ?? err}`,
        );
      });
  }
}

export async function recordSessionDoAliveOnTerminate(port: SessionDoConfigEventsPort): Promise<void> {
  try {
    if (port.rawState?.session_alive_billed) return;
    const tenantId = port.state.tenant_id;
    const sessionId = port.state.session_id;
    const createdAt = port.rawState?.created_at_ms;
    if (!tenantId || !sessionId || !createdAt) return;
    const elapsedMs = Date.now() - createdAt;
    const seconds = Math.floor(elapsedMs / 1000);
    if (seconds <= 0) {
      port.setState({ ...port.state, session_alive_billed: true });
      return;
    }
    const services = await getCfServicesForTenant(port.env, tenantId);
    await services.usage.recordUsage({
      tenantId,
      sessionId,
      agentId: port.state.agent_id || null,
      kind: "session_alive_seconds",
      value: seconds,
    });
    port.setState({ ...port.state, session_alive_billed: true });
    console.log(
      `[session_do] usage emit session_alive_seconds=${seconds} session=${sessionId.slice(0, 12)}`,
    );
  } catch (err) {
    console.error(
      `[session_do] _recordSessionAliveOnTerminate failed: ${(err as Error).message ?? err}`,
    );
  }
}
