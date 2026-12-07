/**
 * Cloudflare `SessionDO` HTTP & WebSocket Transport Port.
 *
 * Isolates DO request routing (`/init`, `/destroy`, `/event`, `/ws`,
 * `/wakeups/cancel`, `/status`, `/pending/:id`, `/events`, `/usage`, `/exec`,
 * `/threads/*`, `/full-status`, `/model-egress`, `/file`, `/__debug_recovery__`,
 * and brain/tool-request internal wakes) behind a typed `SessionDoHttpPort`.
 */

import type { HarnessLease, HistoryStore, SandboxExecutor } from "@open-managed-agents/agent-harness";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import { isSpecEvent } from "@open-managed-agents/api-types";
import type { BrowserHarness, BrowserSession } from "@open-managed-agents/browser-harness";
import type { SessionBudgetGate } from "@open-managed-agents/domain/sessions";
import type { EventLogRepo, StreamRepo } from "@open-managed-agents/event-log";
import {
  applyModelEgressRequest,
  MODEL_EGRESS_ACTION_REQUIRED,
  parseModelEgressRequest,
  type SessionUsageMeter,
} from "@open-managed-agents/managed-agents-application";
import { supportsManagedWorkspaceLifecycle } from "@open-managed-agents/sandbox";
import {
  interruptTurn,
  type LaneStatus,
  type PortsSessionSandbox,
  type SessionSandboxRuntime,
} from "@open-managed-agents/session-runtime";
import {
  interruptedTurnStopReason,
  type SessionExecutionFence,
} from "@open-managed-agents/session-runtime-contract";
import {
  settleOnlyRejectMessage,
  type SettleOnlyReason,
} from "@open-managed-agents/session-runtime-contract/settle-events";
import { customToolResultTranscript } from "@open-managed-agents/session-runtime-contract/worker-continuation";
import type { SqlSessionExecutionStore } from "@open-managed-agents/session-runtime-sql/coordination";
import {
  generateEventId,
  generateOutcomeId,
  logWarn,
  type Env,
  type MonotonicClock,
  type SessionEvent,
  type SystemUserMessageCancelledEvent,
  type SystemUserMessagePendingEvent,
  type UserCustomToolResultEvent,
  type UserDefineOutcomeEvent,
  type UserInterruptEvent,
  type UserMessageEvent,
  type UserToolConfirmationEvent,
  type UserToolResultEvent,
} from "@open-managed-agents/shared";
import { recoverInterruptedState as runRecovery } from "../recovery";
import { readSandboxFileBytes } from "../sandbox-output";
import {
  BRAIN_INTERNAL_PREFIX,
  handleSessionDoBrainRequest,
  type SessionDoBrainBridgeHost,
} from "../session-do-brain-bridge";
import { backfillStaleTurnEvents } from "../stale-turn-settlement";
import type { SqliteHistory } from "../sqlite-history";
import {
  acceptToolResultEvent,
  type SessionToolDispatchController,
  type ToolResultHost,
} from "../tool-dispatch-worker";
import {
  ENQUEUE_WAKE_DELAY_MS,
  INTERRUPT_GRACE_MS,
  type PersistedOutcomeEvaluation,
  type SessionInitParams,
  type SessionState,
} from "./types";

export interface SessionDoHttpPort {
  readonly env: Env;
  readonly sql: SqlStorage;
  readonly state: SessionState;
  readonly rawState: SessionState | undefined;
  readonly processedClock: MonotonicClock;
  readonly threads: Map<string, { agentId: string; agentConfig: AgentConfig }>;
  readonly threadAbortControllers: Map<string, AbortController>;
  readonly turnSettled: Map<AbortController, Promise<void>>;
  readonly interruptIdleOwned: Set<string>;
  readonly executionFences: Map<string, SessionExecutionFence>;
  readonly activeTurnIds: Set<string>;
  readonly outcomeRubricCache: Map<string, string>;
  readonly primaryHarness: HarnessLease;
  readonly streams: StreamRepo | null;
  readonly queue: EventLogRepo;
  readonly usageMeter: SessionUsageMeter;
  readonly activeBudgetGate: SessionBudgetGate | null;
  sandboxWarm: Promise<void>;
  portsSandbox: PortsSessionSandbox<unknown> | null;
  sandbox: SandboxExecutor | null;
  wrappedSandbox: SandboxExecutor | null;
  sandboxRuntime: SessionSandboxRuntime | null;
  browserSession: BrowserSession | null;
  browserHarness: BrowserHarness | null;
  ensureSchema(): void;
  setState(next: SessionState): void;
  ensurePrimaryThread(): void;
  persistAndBroadcastEvent(event: SessionEvent): void;
  broadcastEvent(event: SessionEvent): void;
  broadcastEventIgnoringExecutionFence(event: SessionEvent): void;
  multiplexAlarm(hint: { reason?: string; atMs?: number; backstop?: boolean }): Promise<void>;
  recoverExecutionQueue(): Promise<void>;
  sessionSandboxRuntime(): SessionSandboxRuntime;
  getOrCreateSandbox(): Promise<SandboxExecutor>;
  terminate(reason: string): void;
  ensureToolDispatchController(): SessionToolDispatchController;
  brainBridgeHost(): SessionDoBrainBridgeHost;
  openHistory(): SqliteHistory;
  laneSettleOnlyReason(history: HistoryStore, threadId: string): SettleOnlyReason | null;
  stampEventForPending(event: SessionEvent): void;
  enqueueQueueInputIfNew(event: SessionEvent): boolean;
  broadcastPendingFrame(event: SessionEvent, threadId: string): void;
  schedule(delaySeconds: number, callback: "recoverEventQueue"): Promise<unknown>;
  dispatchEventQueue(threadId?: string): Promise<void>;
  laneLastStatus(history: HistoryStore, threadId: string): LaneStatus | null;
  getExecutionStore(): Promise<SqlSessionExecutionStore | null>;
  settleInterruptedRunnerActions(history: HistoryStore, threadId: string): Promise<number | null>;
  markAcceptedEventsProcessed(eventIds: string[], processedAt: string): void;
  closeToolUsesAfterInterrupt(history: HistoryStore, fence: undefined, threadId: string): number;
  toolUseAlreadyAnswered(toolUseId: string, history: HistoryStore): boolean;
  acceptNoEffectAnswer(event: SessionEvent, history: HistoryStore): Response;
  toolUseExists(toolUseId: string, history: HistoryStore): boolean;
  toolResultHost(): ToolResultHost;
  getWebSockets(tag?: string): WebSocket[];
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  cancelAllWakeups(): Promise<{ cancelled: number }>;
  deriveStatus(): "idle" | "running" | "terminated";
  serializeThreadRow(row: Record<string, unknown>): Record<string, unknown>;
  getOutcomeEvaluations(): PersistedOutcomeEvaluation[];
  agentModelHandle(agent: AgentConfig): string;
  resolveBudgetGate(handle: string): Promise<SessionBudgetGate | null>;
}

/** Route an internal DO HTTP/WebSocket request after cold-start schema/state prep. */
export async function handleSessionDoHttpRequest(
  port: SessionDoHttpPort,
  request: Request,
): Promise<Response> {
  port.ensureSchema();
  const url = new URL(request.url);

  // PUT /init — initialize session
  if (request.method === "PUT" && url.pathname === "/init") {
    const params = (await request.json()) as SessionInitParams;
    port.setState({
      ...port.state,
      agent_id: params.agent_id,
      environment_id: params.environment_id,
      title: params.title,
      session_id: params.session_id || port.state.session_id,
      tenant_id: params.tenant_id ?? "default",
      vault_ids: params.vault_ids ?? [],
      agent_snapshot: params.agent_snapshot,
      environment_snapshot: params.environment_snapshot,
      sandbox_image: params.sandbox_image ?? null,
      vault_credentials: params.vault_credentials,
      event_hooks: params.event_hooks,
      terminated_at: null,
      created_at_ms: port.state.created_at_ms ?? Date.now(),
      session_alive_billed: false,
    });

    port.ensurePrimaryThread();

    if (params.init_events?.length) {
      for (const ev of params.init_events) {
        port.persistAndBroadcastEvent(ev);
      }
    }

    if (request.headers.has("x-oma-workspace-id")) {
      await port.multiplexAlarm({
        reason: "bootstrap_execution",
        atMs: Date.now() + ENQUEUE_WAKE_DELAY_MS,
      });
      void port.recoverExecutionQueue().catch((error) => {
        console.error("[session_do] bootstrap execution wakeup failed", error);
      });
    }

    port.sandboxWarm = port.sessionSandboxRuntime().acquire().then(() => port.portsSandbox?.warm())
      .catch((error) => logWarn({ op: "session_do.sandbox_warm", session_id: port.state.session_id, err: error }, "sandbox warm-up failed"));

    return new Response("ok");
  }

  // DELETE /destroy — tear down sandbox and clean up
  if (request.method === "DELETE" && url.pathname === "/destroy") {
    for (const ctrl of port.threadAbortControllers.values()) {
      ctrl.abort();
    }
    port.threadAbortControllers.clear();
    await port.sandboxWarm;
    await port.primaryHarness.dispose();
    if (!port.sandbox) {
      try { await port.getOrCreateSandbox(); } catch {}
    }
    if (supportsManagedWorkspaceLifecycle(port.sandbox)) {
      try { await port.sandbox.snapshotWorkspaceNow(); } catch {}
    }
    const sandboxBilling = port.sandbox as unknown as {
      emitSandboxActiveNow?: () => Promise<void>;
    } | null;
    if (sandboxBilling?.emitSandboxActiveNow) {
      try { await sandboxBilling.emitSandboxActiveNow(); } catch (err) {
        logWarn({ op: "session_do.destroy.sandbox_emit", session_id: port.state.session_id, err }, "sandbox usage emit failed");
      }
    }
    if (port.sandbox?.destroy) {
      try { await port.sandbox.destroy(); } catch (err) {
        logWarn({ op: "session_do.destroy.sandbox", session_id: port.state.session_id, err }, "sandbox destroy failed");
      }
    }
    port.sandbox = null;
    port.portsSandbox = null;
    port.wrappedSandbox = null;
    port.sandboxRuntime = null;
    if (port.browserSession) {
      try { await port.browserSession.close(); } catch (err) {
        logWarn({ op: "session_do.destroy.browser", session_id: port.state.session_id, err }, "browser session close failed");
      }
      port.browserSession = null;
    }
    port.browserHarness = null;
    port.terminate("session_deleted");

    return new Response("ok");
  }

  if (request.method === "POST" && url.pathname === "/__internal/tool-requests/wake") {
    await port.ensureToolDispatchController().wakeFromExternal();
    return new Response(null, { status: 204 });
  }
  if (request.method === "POST" && url.pathname.startsWith(BRAIN_INTERNAL_PREFIX)) {
    return handleSessionDoBrainRequest(port.brainBridgeHost(), url.pathname, request);
  }

  // POST /event — receive user event, kick off harness
  if (request.method === "POST" && url.pathname === "/event") {
    if (port.rawState?.terminated_at != null || port.rawState?.status === "terminated") {
      return new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Session is terminated and cannot receive new events",
          },
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    }
    const raw = (await request.json()) as SessionEvent & { _mount_file_ids?: string[] };
    const mountFileIds = raw._mount_file_ids;
    delete (raw as { _mount_file_ids?: string[] })._mount_file_ids;
    const body = raw as SessionEvent;
    const targetThreadId =
      (body as unknown as { session_thread_id?: string }).session_thread_id ??
      "sthr_primary";
    if (targetThreadId !== "sthr_primary") {
      let archived = false;
      for (const row of port.sql.exec(
        `SELECT archived_at FROM threads WHERE id = ? LIMIT 1`,
        targetThreadId,
      )) {
        archived = row.archived_at != null;
      }
      if (archived) {
        return new Response(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message: `Thread ${targetThreadId} is archived and cannot receive new events`,
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
    }
    const history = port.openHistory();

    if (mountFileIds && mountFileIds.length > 0 && port.env.FILES_BUCKET) {
      const sandbox = await port.getOrCreateSandbox();
      const tenantId = port.state.tenant_id;
      try { await sandbox.exec("mkdir -p /mnt/session/uploads", 5000); } catch {}
      for (const fid of mountFileIds) {
        try {
          const obj = await port.env.FILES_BUCKET.get(`t/${tenantId}/files/${fid}`);
          if (!obj) continue;
          const buf = await obj.arrayBuffer();
          const path = `/mnt/session/uploads/${fid}`;
          if (sandbox.writeFileBytes) {
            await sandbox.writeFileBytes(path, new Uint8Array(buf));
          } else {
            await sandbox.writeFile(
              path,
              new TextDecoder("utf-8").decode(new Uint8Array(buf)),
            );
          }
        } catch (err) {
          logWarn(
            { op: "session_do.auto_mount.file", session_id: port.state.session_id, file_id: fid, err },
            "auto-mount file write failed",
          );
        }
      }
    }

    if (body.type === "user.message") {
      const um = body as UserMessageEvent;
      const umThread =
        (um as unknown as { session_thread_id?: string })
          .session_thread_id ?? "sthr_primary";
      {
        const settleReason = port.laneSettleOnlyReason(history, umThread);
        if (settleReason !== null) {
          return new Response(
            JSON.stringify({
              type: "error",
              error: {
                type: "invalid_request_error",
                message: settleOnlyRejectMessage(settleReason, ["user.message"]),
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
      }
      port.stampEventForPending(um);
      const enqueued = port.enqueueQueueInputIfNew(um);
      if (enqueued) port.broadcastPendingFrame(um, umThread);
      if (enqueued) {
        try {
          await port.schedule(5, "recoverEventQueue");
        } catch {}
      }
      if (enqueued) await port.dispatchEventQueue(umThread);
      return new Response(null, { status: 202 });
    }

    if (body.type === "user.interrupt") {
      const targetThread =
        (body as unknown as { session_thread_id?: string })
          .session_thread_id ?? "sthr_primary";
      const interrupt = body as UserInterruptEvent & { id?: string; processed_at?: string };
      try {
        await port.ensureToolDispatchController().cancelSession(targetThread);
      } catch (err) {
        console.warn("[interrupt] cancelling durable tool requests failed:", err);
      }
      const result = await interruptTurn({
        activeTurn: () => {
          const ctrl = port.threadAbortControllers.get(targetThread);
          return ctrl ? {
            abort: async () => {
              ctrl.abort();
              port.threadAbortControllers.delete(targetThread);
              const settledTurn = port.turnSettled.get(ctrl);
              if (settledTurn) {
                await Promise.race([settledTurn, new Promise((resolve) => setTimeout(resolve, INTERRUPT_GRACE_MS))]);
              }
            },
          } : null;
        },
        lastStatus: () => port.laneLastStatus(history, targetThread),
        requestDurableInterrupt: async () => {
          const remoteLease = port.rawState?.remote_brain_leases?.[targetThread];
          if (remoteLease) {
            port.executionFences.delete(targetThread);
            port.activeTurnIds.delete(remoteLease.turnId);
            const nextLeases = { ...port.rawState!.remote_brain_leases };
            delete nextLeases[targetThread];
            port.setState({
              ...port.state,
              remote_brain_leases: Object.keys(nextLeases).length > 0 ? nextLeases : undefined,
            });
          }
          const executionStore = await port.getExecutionStore();
          if (executionStore !== null && port.state.tenant_id && port.state.session_id) {
            await executionStore.requestInterrupt({
              workspaceId: port.state.tenant_id,
              sessionId: port.state.session_id,
              laneId: targetThread,
              requestedAt: new Date().toISOString(),
            });
          }
        },
        ownInterruptedIdle: () => { port.interruptIdleOwned.add(targetThread); },
        settlePendingActions: () => port.settleInterruptedRunnerActions(history, targetThread),
        recordInterrupt: () => {
          const interruptAt = port.processedClock.nowIso();
          if (!interrupt.id) interrupt.id = `sevt_${generateEventId()}`;
          interrupt.processed_at = interruptAt;
          port.markAcceptedEventsProcessed([interrupt.id], interruptAt);
          history.append(interrupt);
          port.broadcastEventIgnoringExecutionFence(interrupt);
        },
        closeOpenToolUses: () => port.closeToolUsesAfterInterrupt(history, undefined, targetThread),
        emitIdle: () => {
          const idleEvent: SessionEvent = {
            type: "session.status_idle",
            stop_reason: interruptedTurnStopReason(),
            ...(targetThread !== "sthr_primary" ? { session_thread_id: targetThread } : {}),
          };
          history.append(idleEvent);
          port.broadcastEventIgnoringExecutionFence(idleEvent);
        },
      });
      if (result === "runner_unconfirmed") {
        return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "Runner interrupt was not confirmed. The pending action is still available; reconnect and try again." } }),
          { status: 503, headers: { "content-type": "application/json" } });
      }
      await port.dispatchEventQueue(targetThread);
      return new Response(null, { status: 202 });
    }

    if (body.type === ("session.updated" as SessionEvent["type"])) {
      if ((body as unknown as { resume?: boolean }).resume === true) {
        await port.dispatchEventQueue("sthr_primary");
      }
      return new Response(null, { status: 202 });
    }

    if (body.type === "user.tool_confirmation") {
      const tc = body as UserToolConfirmationEvent;
      const tcThread =
        (tc as unknown as { session_thread_id?: string }).session_thread_id ??
        "sthr_primary";
      if (port.toolUseAlreadyAnswered(tc.tool_use_id, history)) {
        return port.acceptNoEffectAnswer(tc, history);
      }
      port.stampEventForPending(tc);
      const enqueued = port.enqueueQueueInputIfNew(tc);
      if (enqueued) port.broadcastPendingFrame(tc, tcThread);
      if (enqueued) {
        try {
          await port.schedule(5, "recoverEventQueue");
        } catch {}
      }
      if (enqueued) await port.dispatchEventQueue(tcThread);
      return new Response(null, { status: 202 });
    }

    if (body.type === "user.custom_tool_result") {
      const customResult = body as UserCustomToolResultEvent;
      const ctrThread =
        (customResult as unknown as { session_thread_id?: string })
          .session_thread_id ?? "sthr_primary";
      if (port.toolUseAlreadyAnswered(customResult.custom_tool_use_id, history)) {
        return port.acceptNoEffectAnswer(customResult, history);
      }
      if (!port.toolUseExists(customResult.custom_tool_use_id, history)) {
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error",
          message: `custom_tool_use_id ${customResult.custom_tool_use_id} does not match any tool use in this session` } }),
          { status: 400, headers: { "content-type": "application/json" } });
      }
      const stamped = customResult as UserCustomToolResultEvent & { id?: string; processed_at?: string };
      if (!stamped.id) stamped.id = `sevt_${generateEventId()}`;
      stamped.processed_at = port.processedClock.nowIso();
      port.markAcceptedEventsProcessed([stamped.id], stamped.processed_at);
      history.append(customToolResultTranscript(customResult) as unknown as SessionEvent);
      const enqueued = port.enqueueQueueInputIfNew(customResult);
      if (enqueued) port.broadcastPendingFrame(customResult, ctrThread);
      if (enqueued) {
        try {
          await port.schedule(5, "recoverEventQueue");
        } catch {}
      }
      if (enqueued) await port.dispatchEventQueue(ctrThread);
      return new Response(null, { status: 202 });
    }

    if (body.type === "user.tool_result") {
      return acceptToolResultEvent(port.toolResultHost(), body as UserToolResultEvent, history);
    }

    if (body.type === "user.define_outcome") {
      const raw = body as UserDefineOutcomeEvent & {
        outcome?: {
          description?: string;
          criteria?: string[];
          rubric?: UserDefineOutcomeEvent["rubric"];
          verifier?: UserDefineOutcomeEvent["verifier"];
          max_iterations?: number;
        };
      };
      const legacyCriteria = raw.outcome?.criteria;
      const e: UserDefineOutcomeEvent = {
        ...raw,
        description: raw.description ?? raw.outcome?.description ?? "",
        rubric:
          raw.rubric ??
          raw.outcome?.rubric ??
          (Array.isArray(legacyCriteria) && legacyCriteria.length > 0
            ? legacyCriteria.join("\n")
            : undefined),
        verifier: raw.verifier ?? raw.outcome?.verifier,
        max_iterations: raw.max_iterations ?? raw.outcome?.max_iterations,
      };
      const legacyOutcome =
        raw.outcome ??
        {
          description: e.description,
          ...(Array.isArray(legacyCriteria) ? { criteria: legacyCriteria } : {}),
        };
      const hasRubric =
        typeof e.rubric === "string"
          ? e.rubric.trim().length > 0
          : !!e.rubric && (
              (e.rubric.type === "text" && !!e.rubric.content) ||
              (e.rubric.type === "file" && !!e.rubric.file_id)
            );
      if (!e.description && !hasRubric && !e.verifier) {
        return new Response(
          JSON.stringify({ error: "user.define_outcome requires description, rubric, or verifier" }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      const outcome_id =
        e.outcome_id && e.outcome_id.startsWith("outc_")
          ? e.outcome_id
          : generateOutcomeId();
      const echoed: UserDefineOutcomeEvent = {
        ...e,
        outcome_id,
        outcome: legacyOutcome,
      } as UserDefineOutcomeEvent;
      port.outcomeRubricCache.delete(outcome_id);
      history.append(echoed);
      port.broadcastEvent(echoed);
      return new Response(null, { status: 202 });
    }

    return new Response("Unknown event type", { status: 400 });
  }

  // POST /__debug_recovery__
  if (request.method === "POST" && url.pathname === "/__debug_recovery__") {
    const expected = (port.env as { DEBUG_TOKEN?: string }).DEBUG_TOKEN;
    const provided = request.headers.get("x-debug-token");
    if (!expected || !provided || expected !== provided) {
      return new Response("Forbidden", { status: 403 });
    }
    port.ensureSchema();
    if (!port.streams) {
      return new Response("streams unavailable", { status: 500 });
    }
    type Seed =
      | { kind: "stream"; message_id: string; chunks?: string[] }
      | { kind: "tool_use"; id: string; name?: string; tool_kind?: "builtin" | "mcp" | "custom" };
    const body = (await request.json().catch(() => ({}))) as { seed?: Seed[] };
    const seeds = body.seed ?? [];
    const history = port.openHistory();
    for (const s of seeds) {
      if (s.kind === "stream") {
        await port.streams.start(s.message_id, Date.now());
        for (const ch of s.chunks ?? []) await port.streams.appendChunk(s.message_id, ch);
      } else {
        const k = s.tool_kind ?? "builtin";
        const evType =
          k === "mcp" ? "agent.mcp_tool_use" :
          k === "custom" ? "agent.custom_tool_use" :
          "agent.tool_use";
        history.append({ type: evType, id: s.id, name: s.name ?? "test_tool" } as SessionEvent);
      }
    }
    const report = await runRecovery(port.streams, history);
    for (const w of report.warnings) {
      port.broadcastEvent({
        type: "session.warning",
        source: w.source,
        message: w.message,
        details: w.details,
      } as SessionEvent);
    }
    return Response.json({ seeded: seeds.length, ...report });
  }

  // GET /ws — WebSocket upgrade
  if (request.method === "GET" && url.pathname === "/ws") {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const includes = (request.headers.get("x-oma-include") ?? "")
      .split(",")
      .map((s) => s.trim());
    const includeChunks = includes.includes("chunks");
    const includeQueue = includes.includes("queue_lifecycle");
    const replayHeader = request.headers.get("x-oma-replay") === "1";
    const lastEventIdRaw = request.headers.get("Last-Event-ID");
    const lastEventId = lastEventIdRaw !== null
      ? Number.parseInt(lastEventIdRaw, 10)
      : NaN;
    const wantsReplay = replayHeader || Number.isFinite(lastEventId);

    if (includeChunks || includeQueue) {
      port.acceptWebSocket(pair[1], [
        ...(includeChunks ? ["chunks"] : []),
        ...(includeQueue ? ["queue_lifecycle"] : []),
      ]);
    } else {
      port.acceptWebSocket(pair[1]);
    }

    if (wantsReplay) {
      const history = port.openHistory();
      const events = history.getEvents(
        Number.isFinite(lastEventId) ? lastEventId : undefined,
      );
      for (const event of events) {
        if (!includeChunks && !isSpecEvent(event.type)) continue;
        if ((event as { transcript_only?: boolean }).transcript_only) continue;
        pair[1].send(JSON.stringify(event));
      }
    }

    if (includeChunks) {
      try {
        for (const threadId of port.queue.threadsWithQueueInputs()) {
          for (const row of port.queue.listQueue(threadId)) {
            let parsed: SessionEvent;
            try {
              parsed = JSON.parse(row.data) as SessionEvent;
            } catch {
              continue;
            }
            const pendingFrame: SystemUserMessagePendingEvent = {
              type: "system.user_message_pending",
              event_id: row.event_id,
              pending_seq: row.seq,
              enqueued_at: row.enqueued_at,
              session_thread_id: row.session_thread_id,
              event: parsed,
            };
            pair[1].send(JSON.stringify(pendingFrame));
          }
        }
      } catch (err) {
        console.warn(
          `[ws-replay] pending queue replay failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  if (request.method === "POST" && url.pathname === "/wakeups/cancel") {
    const cancelled = await port.cancelAllWakeups();
    return Response.json(cancelled);
  }

  // GET /status
  if (request.method === "GET" && url.pathname === "/status") {
    return Response.json({
      status: port.deriveStatus(),
      agent_id: port.state.agent_id,
      environment_id: port.state.environment_id,
      usage: {
        input_tokens: port.state.input_tokens,
        output_tokens: port.state.output_tokens,
      },
    });
  }

  // DELETE /pending/:event_id
  if (request.method === "DELETE" && url.pathname.startsWith("/pending/")) {
    const eventId = decodeURIComponent(url.pathname.slice("/pending/".length));
    const cancelledAt = Date.now();
    const cancelledAtIso = new Date(cancelledAt).toISOString();
    const store = await port.getExecutionStore();
    type NotQueuedReason = "already_processing" | "already_cancelled" | "already_completed" | "held_after_exhausted" | "not_found";
    let notQueued: { reason: NotQueuedReason; processedAt?: string } | null = null;
    let durableCancelled = store === null;
    if (store !== null) {
      const result = await store.cancelQueued({
        workspaceId: port.state.tenant_id!,
        sessionId: port.state.session_id!,
        executionId: eventId,
        cancelledAt: cancelledAtIso,
      });
      if (result.type === "cancelled") {
        durableCancelled = true;
      } else {
        durableCancelled = false;
        notQueued = {
          reason: result.reason,
          ...(result.execution?.attempt?.claimedAt
            ? { processedAt: result.execution.attempt.claimedAt }
            : result.execution?.settledAt
              ? { processedAt: result.execution.settledAt }
              : {}),
        };
      }
    }
    const localRow = durableCancelled
      ? port.queue.cancelQueueByEventId(eventId, cancelledAt)
      : null;
    if (store === null && localRow === null) {
      durableCancelled = false;
      notQueued = { reason: "not_found" };
    }
    if (!durableCancelled) {
      return new Response(JSON.stringify({
        cancelled: false,
        reason: notQueued?.reason ?? "already_processing",
        id: eventId,
        ...(notQueued?.processedAt ? { processed_at: notQueued.processedAt } : {}),
      }), { status: 409, headers: { "content-type": "application/json" } });
    }
    const row = localRow ?? {
      seq: 0,
      event_id: eventId,
      session_thread_id: "sthr_primary",
      enqueued_at: cancelledAt,
      type: "",
      data: "",
      cancelled_at: cancelledAt,
    };
    port.broadcastEvent({
      type: "system.user_message_cancelled",
      pending_seq: row.seq,
      event_id: row.event_id,
      session_thread_id: row.session_thread_id,
      cancelled_at: cancelledAt,
    } as SystemUserMessageCancelledEvent);
    return new Response(JSON.stringify({ cancelled: true, id: row.event_id, cancelled_at: cancelledAtIso }),
      { status: 200, headers: { "content-type": "application/json" } });
  }

  // GET /events
  if (request.method === "GET" && url.pathname === "/events") {
    await backfillStaleTurnEvents({
      binding: port.env.MAIN_MCP,
      workspaceId: port.state.tenant_id,
      sessionId: port.state.session_id,
      history: port.openHistory(),
      sockets: () => port.getWebSockets(),
    });
    const limitParam = url.searchParams.get("limit");
    let limit = limitParam ? parseInt(limitParam, 10) : 100;
    if (isNaN(limit) || limit < 1) limit = 100;
    if (limit > 1000) limit = 1000;

    const order = url.searchParams.get("order") === "desc" ? "DESC" : "ASC";
    const afterSeqParam = url.searchParams.get("after_seq");
    const afterSeq = afterSeqParam ? parseInt(afterSeqParam, 10) : 0;

    const query = `SELECT seq, type, data, ts, processed_at, cancelled_at FROM events WHERE seq > ? AND json_extract(data, '$.transcript_only') IS NULL ORDER BY seq ${order} LIMIT ?`;
    let rows: ReturnType<ReturnType<typeof port.sql.exec>["toArray"]>;
    {
      let lastErr: unknown;
      let attempt = 0;
      const maxAttempts = 3;
      for (;;) {
        try {
          rows = port.sql.exec(query, afterSeq, limit + 1).toArray();
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const transient = /storage operation exceeded timeout|object to be reset/i.test(msg);
          attempt++;
          if (!transient || attempt >= maxAttempts) {
            lastErr = err;
            break;
          }
          await new Promise((r) => setTimeout(r, 100 * attempt));
        }
      }
      if (!rows!) throw lastErr;
    }

    const hasMore = rows.length > limit;
    const resultRows = hasMore ? rows.slice(0, limit) : rows;

    const events = resultRows.map((row) => {
      let data: unknown;
      try {
        data = JSON.parse(row.data as string);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        data = { _parse_error: msg, _raw_preview: String(row.data ?? "").slice(0, 200) };
      }
      const queued = row.processed_at === null || row.processed_at === undefined;
      if (data !== null && typeof data === "object") {
        const record = data as Record<string, unknown>;
        if (!queued) record.processed_at_ms = row.processed_at;
        if (row.cancelled_at !== null && row.cancelled_at !== undefined) {
          record.cancelled_at_ms = row.cancelled_at;
        }
      }
      return {
        seq: queued ? null : row.seq,
        type: row.type,
        data,
        ts: row.ts,
      };
    });

    if (port.env.FILES_BUCKET) {
      await Promise.all(
        events.map(async (e) => {
          const meta = (e.data as { _spilled?: { r2_key: string; original_bytes: number } } | null)?._spilled;
          if (!meta) return;
          try {
            const obj = await port.env.FILES_BUCKET!.get(meta.r2_key);
            if (!obj) {
              (e.data as Record<string, unknown>)._spill_lost = true;
              return;
            }
            const text = await obj.text();
            try {
              e.data = JSON.parse(text);
            } catch (parseErr) {
              (e.data as Record<string, unknown>)._spill_parse_error = (parseErr instanceof Error ? parseErr.message : String(parseErr)).slice(0, 200);
            }
          } catch (err) {
            (e.data as Record<string, unknown>)._spill_get_error = (err instanceof Error ? err.message : String(err)).slice(0, 200);
          }
        }),
      );
    }

    const lastSeq = resultRows.length > 0 ? resultRows[resultRows.length - 1].seq : null;
    return Response.json({
      data: events,
      has_more: hasMore,
      next_page: hasMore && lastSeq !== null ? `seq_${lastSeq}` : null,
    });
  }

  // POST /usage
  if (request.method === "POST" && url.pathname === "/usage") {
    const body = (await request.json()) as {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      session_thread_id?: string;
    };
    const threadId = body.session_thread_id ?? "sthr_primary";
    port.usageMeter.credit(threadId, {
      input_tokens: body.input_tokens ?? 0,
      output_tokens: body.output_tokens ?? 0,
      cache_creation_input_tokens: body.cache_creation_input_tokens,
      cache_read_input_tokens: body.cache_read_input_tokens,
    });
    return Response.json({
      input_tokens: port.state.input_tokens,
      output_tokens: port.state.output_tokens,
    });
  }

  // POST /exec
  if (request.method === "POST" && url.pathname === "/exec") {
    const body = (await request.json()) as { command?: string; timeout_ms?: number };
    const command = body.command;
    const timeoutMs = body.timeout_ms ?? 60_000;
    if (!command || typeof command !== "string") {
      return new Response(JSON.stringify({ error: "command (string) required" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    try {
      const sandbox = await port.getOrCreateSandbox();
      const needsSubshell = command.includes("\n") || /\bset\s+-[a-z]*e[a-z]*\b/.test(command);
      const wrapped = needsSubshell ? `( ${command}\n)` : command;
      const raw = await sandbox.exec(wrapped, timeoutMs);
      const m = raw.match(/^exit=(-?\d+)\n([\s\S]*)$/);
      const exit_code = m ? parseInt(m[1], 10) : -1;
      const output = m ? m[2] : raw;
      return Response.json({
        exit_code,
        output: output.length > 100_000 ? output.slice(0, 100_000) + "\n...(truncated)" : output,
        truncated: output.length > 100_000,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Response.json(
        { exit_code: -1, output: `sandbox exec error: ${msg}`, error: true },
        { status: 500 },
      );
    }
  }

  // GET /threads
  if (request.method === "GET" && url.pathname === "/threads") {
    const includeArchived = url.searchParams.get("include_archived") === "true";
    const cursor = includeArchived
      ? port.sql.exec(
          `SELECT id, agent_id, agent_name, parent_thread_id, created_at, archived_at
             FROM threads ORDER BY created_at`,
        )
      : port.sql.exec(
          `SELECT id, agent_id, agent_name, parent_thread_id, created_at, archived_at
             FROM threads WHERE archived_at IS NULL ORDER BY created_at`,
        );
    const data = [] as Array<Record<string, unknown>>;
    for (const row of cursor) {
      data.push(port.serializeThreadRow(row));
    }
    return Response.json({ data });
  }

  // GET /threads/:thread_id
  const threadGetMatch = url.pathname.match(/^\/threads\/([^/]+)$/);
  if (request.method === "GET" && threadGetMatch) {
    const threadId = threadGetMatch[1];
    let row: Record<string, unknown> | undefined;
    for (const r of port.sql.exec(
      `SELECT id, agent_id, agent_name, parent_thread_id, created_at, archived_at
         FROM threads WHERE id = ? LIMIT 1`,
      threadId,
    )) {
      row = r;
    }
    if (!row) {
      return Response.json(
        { error: { type: "not_found", message: `thread ${threadId} not found` } },
        { status: 404 },
      );
    }
    return Response.json(port.serializeThreadRow(row));
  }

  // POST /threads/:thread_id/archive
  const threadArchiveMatch = url.pathname.match(/^\/threads\/([^/]+)\/archive$/);
  if (request.method === "POST" && threadArchiveMatch) {
    const threadId = threadArchiveMatch[1];
    if (threadId === "sthr_primary") {
      return Response.json(
        { error: { type: "invalid_request", message: "cannot archive the primary thread" } },
        { status: 400 },
      );
    }
    let exists = false;
    for (const _ of port.sql.exec(
      `SELECT 1 FROM threads WHERE id = ? LIMIT 1`,
      threadId,
    )) {
      exists = true;
    }
    if (!exists) {
      return Response.json(
        { error: { type: "not_found", message: `thread ${threadId} not found` } },
        { status: 404 },
      );
    }
    port.sql.exec(
      `UPDATE threads SET archived_at = ? WHERE id = ? AND archived_at IS NULL`,
      Date.now(),
      threadId,
    );
    port.threads.delete(threadId);
    let row: Record<string, unknown> | undefined;
    for (const r of port.sql.exec(
      `SELECT id, agent_id, agent_name, parent_thread_id, created_at, archived_at
         FROM threads WHERE id = ? LIMIT 1`,
      threadId,
    )) {
      row = r;
    }
    return Response.json(port.serializeThreadRow(row!));
  }

  // GET /threads/:thread_id/events
  const threadEventsMatch = url.pathname.match(/^\/threads\/([^/]+)\/events$/);
  if (request.method === "GET" && threadEventsMatch) {
    const threadId = threadEventsMatch[1];
    const limit = Math.min(
      parseInt(url.searchParams.get("limit") ?? "200", 10) || 200,
      1000,
    );
    const afterSeq = parseInt(url.searchParams.get("after_seq") ?? "0", 10) || 0;
    const order = url.searchParams.get("order") === "desc" ? "DESC" : "ASC";
    const cursor = port.sql.exec(
      `SELECT seq, type, data, ts, processed_at, cancelled_at, session_thread_id
         FROM events
         WHERE json_extract(data, '$.transcript_only') IS NULL AND session_thread_id = ? AND seq > ?
         ORDER BY seq ${order} LIMIT ?`,
      threadId,
      afterSeq,
      limit,
    );
    const data = [] as Array<Record<string, unknown>>;
    for (const row of cursor) {
      const ev = JSON.parse(row.data as string);
      const queued = row.processed_at == null;
      if (!queued) ev.processed_at_ms = row.processed_at;
      if (row.cancelled_at != null) ev.cancelled_at_ms = row.cancelled_at;
      if (row.session_thread_id != null) ev.session_thread_id = row.session_thread_id;
      data.push({
        seq: queued ? null : row.seq,
        type: row.type,
        ts: row.ts,
        data: ev,
      });
    }
    return Response.json({ data });
  }

  // GET /full-status
  if (request.method === "GET" && url.pathname === "/full-status") {
    port.openHistory();
    const outcomeEvaluations = port.getOutcomeEvaluations();
    return Response.json({
      status: port.deriveStatus(),
      usage: {
        input_tokens: port.state.input_tokens,
        output_tokens: port.state.output_tokens,
      },
      outcome_evaluations: outcomeEvaluations,
    });
  }

  // POST /model-egress
  if (request.method === "POST" && url.pathname === "/model-egress") {
    const egress = parseModelEgressRequest(await request.json().catch(() => null));
    if (egress === null) {
      return Response.json({ error: MODEL_EGRESS_ACTION_REQUIRED }, { status: 400 });
    }
    let gate = port.activeBudgetGate;
    if (!gate) {
      const handle = port.agentModelHandle(
        (port.state.agent_snapshot ?? { model: port.env.ANTHROPIC_MODEL }) as AgentConfig,
      );
      gate = await port.resolveBudgetGate(handle);
    }
    return Response.json(applyModelEgressRequest(gate, egress));
  }

  // GET /file?path=...
  if (request.method === "GET" && url.pathname === "/file") {
    const path = url.searchParams.get("path");
    if (!path) return new Response("path query param required", { status: 400 });
    try {
      const sandbox = await port.getOrCreateSandbox();
      let bytes: Uint8Array;
      try {
        bytes = await readSandboxFileBytes(sandbox, path, 15000);
      } catch (err) {
        return new Response(`read failed: ${(err as Error).message.slice(0, 300)}`, { status: 404 });
      }
      return new Response(bytes, {
        headers: { "Content-Type": "application/octet-stream" },
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return new Response(`read error: ${msg}`, { status: 500 });
    }
  }

  return new Response("Not found", { status: 404 });
}
