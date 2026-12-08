// SessionRegistry — Node thin shell around the unified SessionStateMachine.
//
// One SessionRegistry per process; one SessionStateMachine per active
// session, lazily created on first request. The shell's job is:
//
//   1. Hold the per-process deps (sql, hub, services, env-derived
//      config) in its closure.
//   2. Lazily build a SessionStateMachine on first access. The machine
//      itself owns the per-session sandbox + adapter.
//   3. Run a one-shot bootstrap() at process start to wake any session
//      whose row was left status='running' by a prior process (orphan
//      recovery via the unified machine.onWake path).
//
// Mirrors what apps/agent's SessionDO will become in Phase 3 (a thin
// shell around the same machine, with `alarm()` instead of bootstrap()
// as the orphan-detection trigger).
//
// Sandbox provisioning (memory mounts, /mnt/session/outputs, vault
// outbound, optional workspace-restore) is delegated to the
// SandboxOrchestrator from `@open-managed-agents/sandbox/orchestrator`
// — same interface CF wires for the OmaSandbox path. Per-runtime
// mounters were removed in P5.

import { join } from "node:path";
import {
  RuntimeAdapterImpl,
  SessionStateMachine,
} from "@open-managed-agents/session-runtime";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { SqlStreamRepo, type SqlEventLog } from "@open-managed-agents/event-log/sql";
import type { SandboxPort } from "@open-managed-agents/sandbox";
import type {
  OrchestratorMemoryMount,
  SandboxOrchestrator,
} from "@open-managed-agents/sandbox/orchestrator";
import type { AgentStore } from "@open-managed-agents/agent-store";
import { loadRuntimeAgentSnapshot } from "@open-managed-agents/managed-agents-adapters-runtime";
import type { MemoryStoreService } from "@open-managed-agents/memory-store";
import type {
  AgentConfig,
  SessionEvent,
  UserMessageEvent,
} from "@open-managed-agents/shared";
import type { LanguageModel } from "ai";
import { getLogger } from "@open-managed-agents/observability";
import type { EventStreamHub } from "./lib/event-stream-hub.js";
import {
  createNodeHarnessUsageLedger,
  ledgerToApiTokenUsage,
  type NodeHarnessUsageLedger,
} from "./lib/node-harness-usage.js";
import {
  initialSessionRegistryFsmState,
  stepSessionRegistry,
  type SessionRegistryFsmState,
  type SessionRegistryInput,
  type SessionRegistryPhase,
  type SessionRegistryStepResult,
} from "./session-registry-fsm.js";

const log = getLogger("session-registry");

export class SessionRegistryClosedError extends Error {
  override readonly name = "SessionRegistryClosedError";
  readonly sessionId: string;
  readonly phase: SessionRegistryPhase;

  constructor(sessionId: string, phase: SessionRegistryPhase) {
    super(`SessionRegistry is ${phase}; cannot initialize session "${sessionId}"`);
    this.sessionId = sessionId;
    this.phase = phase;
  }
}

export interface SessionRegistryDeps {
  sql: SqlClient;
  hub: EventStreamHub;
  agentStore: AgentStore;
  memoryService: MemoryStoreService;
  /** Sandbox provisioning — vault outbound, mounts, backup-restore.
   *  Replaces the per-runtime buildMemoryMounter / buildSessionOutputsMounter
   *  hooks from before P5. */
  sandboxOrchestrator: SandboxOrchestrator;

  /** Build the per-session event log. Mirrors main-node's existing
   *  newEventLog(sid) — keeps the stamp closure local to the shell. */
  newEventLog(sessionId: string): SqlEventLog;

  /** Build the per-session sandbox. The shell knows how to assemble a
   *  LocalSubprocess / E2B / Daytona / etc., the machine doesn't. */
  buildSandbox(sessionId: string, workdir: string): Promise<SandboxPort>;

  /** Build the LanguageModel for the agent. Reads env / model cards,
   *  applies custom headers, picks the right provider. Async when the
   *  shell looks up a model card by handle. */
  buildModel(
    agent: AgentConfig,
    tenantId: string,
  ): LanguageModel | Promise<LanguageModel>;

  /** Build harness tools. Returns the tools dict the harness expects. */
  buildTools(
    agent: AgentConfig,
    sandbox: SandboxPort,
    tenantId: string,
    sessionId: string,
  ): Promise<unknown>;

  /** Build harness instance + context. Each is platform-neutral so the
   *  machine just calls .run(ctx). */
  buildHarness(agent: AgentConfig): {
    run: (ctx: unknown) => Promise<void>;
    dispose?: (reason: "replace" | "shutdown" | "destroy") => Promise<void>;
  };
  buildHarnessContext(input: {
    agent: AgentConfig;
    userMessage: UserMessageEvent;
    sandbox: SandboxPort;
    tools: unknown;
    model: LanguageModel;
    sessionId: string;
    tenantId: string;
    eventLog: SqlEventLog;
    usageLedger: NodeHarnessUsageLedger;
  }): Promise<unknown>;

  /** Sandbox workdir root, e.g. /app/data/sandboxes. Per-session dirs
   *  are joined under it. */
  sandboxWorkdirRoot: string;

  /** SQL dialect under the SqlClient. Threaded through to SqlStreamRepo
   *  so its appendChunk picks the right JSON-array append (json_insert
   *  on sqlite, jsonb concat on postgres). */
  sqlDialect?: "sqlite" | "postgres" | "mysql";
}

export interface SessionEntry {
  machine: SessionStateMachine;
  sandbox: SandboxPort;
  eventLog: SqlEventLog;
  usageLedger: NodeHarnessUsageLedger;
}

type RuntimeSlot =
  | {
      kind: "building";
      buildId: number;
      promise: Promise<SessionEntry>;
      settled: Promise<void>;
    }
  | {
      kind: "ready";
      buildId: number;
      entry: SessionEntry;
    };

export class SessionRegistry {
  private fsmState: SessionRegistryFsmState = initialSessionRegistryFsmState();
  private runtimeSlots = new Map<string, RuntimeSlot>();
  private shutdownPromise: Promise<void> | null = null;

  constructor(private deps: SessionRegistryDeps) {}

  /** Current immutable FSM snapshot (phase + per-session slot states). */
  get state(): SessionRegistryFsmState {
    return this.fsmState;
  }

  /** Current registry lifecycle phase (`open | shutting_down | closed`). */
  get phase(): SessionRegistryPhase {
    return this.fsmState.phase;
  }

  async getApiTokenUsage(
    sessionId: string,
  ): Promise<ReturnType<typeof ledgerToApiTokenUsage> | null> {
    const slot = this.runtimeSlots.get(sessionId);
    if (slot === undefined) return null;
    if (slot.kind === "ready") {
      return ledgerToApiTokenUsage(slot.entry.usageLedger);
    }
    try {
      const resolved = await slot.promise;
      return ledgerToApiTokenUsage(resolved.usageLedger);
    } catch {
      return null;
    }
  }

  /**
   * Get-or-create the SessionStateMachine for a session. Lazy: the
   * sandbox + adapter aren't built until first access. Cached: the same
   * machine is reused across HTTP requests (so chokidar watcher /
   * recovery / repeated user.messages all hit the same in-memory state).
   *
   * Rejects once shutdown has begun (`shutting_down` / `closed`). Failed
   * builds roll back any allocated sandbox and evict their slot so retries
   * are never permanently poisoned.
   */
  async getOrCreate(sessionId: string, tenantId: string): Promise<SessionEntry> {
    const step = this.applyFsm({ type: "get_or_create", sessionId });
    if (!step.ok) {
      throw new SessionRegistryClosedError(sessionId, this.fsmState.phase);
    }

    const effect = step.effects[0];
    if (!effect) {
      throw new SessionRegistryClosedError(sessionId, this.fsmState.phase);
    }

    switch (effect.type) {
      case "reuse_ready": {
        const slot = this.runtimeSlots.get(sessionId);
        if (slot?.kind === "ready" && slot.buildId === effect.buildId) {
          return slot.entry;
        }
        throw new Error(`SessionRegistry runtime slot mismatch for ready session "${sessionId}"`);
      }
      case "join_building": {
        const slot = this.runtimeSlots.get(sessionId);
        if (slot?.kind === "building" && slot.buildId === effect.buildId) {
          return slot.promise;
        }
        throw new Error(`SessionRegistry runtime slot mismatch for building session "${sessionId}"`);
      }
      case "start_build": {
        let resolvePromise!: (entry: SessionEntry) => void;
        let rejectPromise!: (err: unknown) => void;
        const promise = new Promise<SessionEntry>((resolve, reject) => {
          resolvePromise = resolve;
          rejectPromise = reject;
        });
        const settled = promise.then(() => undefined, () => undefined);
        this.runtimeSlots.set(sessionId, {
          kind: "building",
          buildId: effect.buildId,
          promise,
          settled,
        });
        void this.build(sessionId, tenantId, effect.buildId).then(resolvePromise, rejectPromise);
        return promise;
      }
      default:
        throw new Error(`SessionRegistry unexpected get_or_create effect "${effect.type}"`);
    }
  }

  /**
   * Process-startup orphan reconciliation. Reads sessions WHERE
   * status='running' and calls onWake() on each. Survivors of a prior
   * crash get their event log cleaned up (placeholder agent.message +
   * tool_result events injected) and the row flips back to 'idle'.
   *
   * No automatic re-execution of the interrupted turn — the user gets
   * a clean state and can retry by sending a new user.message. Mirrors
   * what apps/main-node did inline before this refactor.
   */
  async bootstrap(): Promise<void> {
    if (this.fsmState.phase !== "open") return;
    const r = await this.deps.sql
      .prepare(
        `SELECT id, tenant_id FROM sessions WHERE status='running' AND turn_id IS NOT NULL`,
      )
      .all<{ id: string; tenant_id: string }>();
    const rows = r.results ?? [];
    if (rows.length === 0) return;
    log.info({ op: "session_registry.bootstrap", recovering: rows.length }, `bootstrap: recovering ${rows.length} interrupted session(s)`);
    for (const row of rows) {
      if (this.fsmState.phase !== "open") return;
      let entry: SessionEntry;
      try {
        entry = await this.getOrCreate(row.id, row.tenant_id);
      } catch (err) {
        if (err instanceof SessionRegistryClosedError) return;
        throw err;
      }
      try {
        await entry.machine.onWake();
      } catch (err) {
        log.error(
          { err, op: "session_registry.bootstrap.on_wake_failed", session_id: row.id },
          `bootstrap onWake(${row.id}) failed`,
        );
      }
    }
  }

  /**
   * Tear down all in-process sessions on shutdown. Idempotent: transitions
   * `open -> shutting_down -> closed`, rejects new `getOrCreate()` calls,
   * waits for and destroys any in-flight `building` sandboxes, and shuts
   * down every `ready` machine before resolving.
   */
  async shutdown(): Promise<void> {
    if (!this.shutdownPromise) {
      this.shutdownPromise = this.performShutdown();
    }
    return this.shutdownPromise;
  }

  /**
   * Abort the in-flight harness for a session. Routed from
   * POST /v1/sessions/:id/events when the body contains a `user.interrupt`
   * event. No-op if the session has no machine yet (nothing to interrupt).
   * The machine's adapter handles emitting the session-side
   * agent.message_stream_end(status="aborted") event chain.
   */
  interrupt(sessionId: string): void {
    const slot = this.runtimeSlots.get(sessionId);
    if (!slot) return;
    if (slot.kind === "ready") {
      this.invokeInterrupt(slot.entry.machine);
      return;
    }
    slot.promise
      .then((entry) => {
        this.invokeInterrupt(entry.machine);
      })
      .catch(() => {
        /* getOrCreate failed — nothing to abort */
      });
  }

  // ── helpers ─────────────────────────────────────────────────────────

  private applyFsm(input: SessionRegistryInput): SessionRegistryStepResult {
    const result = stepSessionRegistry(this.fsmState, input);
    this.fsmState = result.state;
    for (const effect of result.effects) {
      if (effect.type === "evict_slot") {
        const current = this.runtimeSlots.get(effect.sessionId);
        if (current?.buildId === effect.buildId) {
          this.runtimeSlots.delete(effect.sessionId);
        }
      }
    }
    return result;
  }

  private async performShutdown(): Promise<void> {
    const step = this.applyFsm({ type: "begin_shutdown" });
    const tasks: Promise<void>[] = [];

    for (const effect of step.effects) {
      if (effect.type !== "teardown_ready") continue;
      const slot = this.runtimeSlots.get(effect.sessionId);
      tasks.push(
        (async () => {
          try {
            if (slot?.kind === "ready" && slot.buildId === effect.buildId) {
              await slot.entry.machine.shutdown();
            }
          } catch (err) {
            log.warn(
              { err, op: "session_registry.shutdown.session_failed", session_id: effect.sessionId },
              `session shutdown(${effect.sessionId}) failed`,
            );
          } finally {
            this.applyFsm({
              type: "teardown_completed",
              sessionId: effect.sessionId,
              buildId: effect.buildId,
            });
          }
        })(),
      );
    }

    for (const slot of this.runtimeSlots.values()) {
      if (slot.kind === "building") {
        tasks.push(slot.settled);
      }
    }

    await Promise.all(tasks);
  }

  private invokeInterrupt(machine: SessionStateMachine): void {
    const m = machine as unknown as {
      interrupt?: () => void;
      abortInFlight?: () => void;
    };
    if (typeof m.interrupt === "function") m.interrupt();
    else if (typeof m.abortInFlight === "function") m.abortInFlight();
    // If the machine doesn't expose either method, the user.interrupt
    // event is appended to the log by the route handler (P3 wires the
    // actual abort plumbing into SessionStateMachine).
  }

  private async safeDestroySandbox(
    sessionId: string,
    sandbox: SandboxPort,
    reason: "build_failed" | "shutdown",
  ): Promise<void> {
    if (!sandbox.destroy) return;
    try {
      await sandbox.destroy();
    } catch (err) {
      log.warn(
        { err, op: "session_registry.sandbox_destroy_failed", session_id: sessionId, reason },
        `failed to destroy sandbox during ${reason} rollback`,
      );
    }
  }

  private async build(
    sessionId: string,
    tenantId: string,
    buildId: number,
  ): Promise<SessionEntry> {
    const sandboxWorkdir = join(this.deps.sandboxWorkdirRoot, sessionId);
    let sandbox: SandboxPort;
    try {
      sandbox = await this.deps.buildSandbox(sessionId, sandboxWorkdir);
    } catch (err) {
      this.applyFsm({ type: "build_failed", sessionId, buildId });
      throw err;
    }

    const acquired = this.applyFsm({ type: "sandbox_acquired", sessionId, buildId });
    if (acquired.effects.some((effect) => effect.type === "destroy_sandbox")) {
      await this.safeDestroySandbox(sessionId, sandbox, "shutdown");
      this.applyFsm({ type: "rollback_completed", sessionId, buildId });
      throw new SessionRegistryClosedError(sessionId, this.fsmState.phase);
    }

    let entry: SessionEntry;
    try {
      // Resolve the per-session memory bindings + outputs flag, then hand
      // the whole bundle to the orchestrator. The orchestrator owns
      // ordering (restore first, mounts last) so
      // the registry no longer reasons about it.
      const memoryBindings = await this.deps.sql
        .prepare(`SELECT store_id, access FROM session_memory_stores WHERE session_id = ?`)
        .bind(sessionId)
        .all<{ store_id: string; access: string }>();
      const memoryMounts: OrchestratorMemoryMount[] = [];
      for (const binding of memoryBindings.results ?? []) {
        const store = await this.deps.memoryService.getStore({ tenantId, storeId: binding.store_id });
        if (!store) continue;
        memoryMounts.push({
          storeName: store.name,
          storeId: binding.store_id,
          readOnly: binding.access === "read_only",
        });
      }
      await this.deps.sandboxOrchestrator.provision(sandbox, {
        sessionId,
        tenantId,
        memoryMounts,
        mountOutputs: true,
        backup: { restoreOnWarm: true },
      });

      const eventLog = this.deps.newEventLog(sessionId);
      const streams = new SqlStreamRepo(this.deps.sql, sessionId, this.deps.sqlDialect ?? "sqlite");

      const adapter = new RuntimeAdapterImpl({
        sql: this.deps.sql,
        eventLog,
        streams,
        sandbox,
        // Node has no eviction — leave hintTurnInFlight unset.
      });

      const usageLedger = createNodeHarnessUsageLedger();

      const machine = new SessionStateMachine({
        sessionId,
        tenantId,
        adapter,
        sandbox,
        loadAgent: async (agentId) => {
          // The session snapshot is the frozen user config plus the integration
          // MCP wiring refreshed on resume. Sub-agents still resolve live.
          const stored = await this.deps.sql
            .prepare(`SELECT agent_id, agent_snapshot FROM sessions WHERE id = ?`)
            .bind(sessionId)
            .first<{ agent_id: string | null; agent_snapshot: string | null }>();
          if (stored?.agent_id === agentId && stored.agent_snapshot) {
            try {
              return JSON.parse(stored.agent_snapshot) as AgentConfig;
            } catch {
              // Fall through to the live agent.
            }
          }
          return (await loadRuntimeAgentSnapshot(this.deps.agentStore, tenantId, agentId)) as AgentConfig | null;
        },
        // Memory + outputs mounting happens in the orchestrator above.
        // SessionStateMachine still accepts the hooks for CF parity but
        // Node passes no-ops since the work has already been done.
        mountMemoryStores: async () => {},
        mountSessionOutputs: async () => {},
        buildModel: (agent) => this.deps.buildModel(agent, tenantId),
        buildTools: (agent, sb) => this.deps.buildTools(agent, sb, tenantId, sessionId),
        buildHarness: (agent) => this.deps.buildHarness(agent),
        buildHarnessContext: (input) =>
          this.deps.buildHarnessContext({
            ...input,
            sessionId,
            tenantId,
            eventLog,
            usageLedger,
          }),
        beforeSandboxDestroy: async () => {
          await this.deps.sandboxOrchestrator.snapshotWorkspaceNow(sandbox, {
            sessionId,
            tenantId,
          });
        },
        publish: (event: SessionEvent) => this.deps.hub.publish(sessionId, event),
      });

      entry = { machine, sandbox, eventLog, usageLedger };
    } catch (err) {
      this.applyFsm({ type: "build_failed", sessionId, buildId });
      await this.safeDestroySandbox(sessionId, sandbox, "build_failed");
      this.applyFsm({ type: "rollback_completed", sessionId, buildId });
      throw err;
    }

    const committed = this.applyFsm({ type: "build_succeeded", sessionId, buildId });
    if (committed.effects.some((effect) => effect.type === "destroy_sandbox")) {
      await this.safeDestroySandbox(sessionId, sandbox, "shutdown");
      this.applyFsm({ type: "rollback_completed", sessionId, buildId });
      throw new SessionRegistryClosedError(sessionId, this.fsmState.phase);
    }

    this.runtimeSlots.set(sessionId, { kind: "ready", buildId, entry });
    return entry;
  }
}
