// SessionStateMachine — single source for turn lifecycle on both CF and
// Node. Phase 2 of the unified-runtime plan: Node adopts this; Phase 3
// CF SessionDO becomes a thin shell that constructs one of these.
//
// Surface (callable from per-platform shell):
//
//   runHarnessTurn(agentId, userMessage)
//     beginTurn → harness.run → endTurn. The whole body is the
//     extracted-and-generalised version of what apps/main-node ran
//     inline before; the same body will replace the CF SessionDO's
//     drainEventQueue+turn-runtime stack in Phase 3.
//
//   onWake()
//     Detect orphan turns (sessions row marked 'running' with a
//     turn_id we don't recognise as our own active turn) and reconcile
//     them via recoverInterruptedState. Called from:
//       - CF DO alarm() (every 30s while a turn is in flight, and on
//         cold start when a request hits an evicted DO)
//       - Node SessionRegistry.bootstrap() at process start
//       - Anywhere a stale-state hint is useful (e.g. an SSE reconnect)
//
//   destroy()
//     Mark the session destroyed. End-of-life signal for graceful
//     shutdown.
//
// Per-platform polymorphism is entirely in the RuntimeAdapter the
// machine holds (one impl, both platforms via SqlClient + the optional
// hintTurnInFlight callback).

import { nanoid } from "nanoid";
import type {
  AgentConfig,
  SessionEvent,
  UserMessageEvent,
} from "@open-managed-agents/shared";
import type { LanguageModel } from "ai";
import { recoverInterruptedState } from "./recovery";
import type { OrphanTurn, RuntimeAdapter, TurnId } from "./ports";
import type { SandboxPort } from "@open-managed-agents/sandbox";
import {
  activeSessionTurnId,
  assertSessionMachineInvariants,
  hasInflightSessionTurn,
  initialSessionMachineState,
  isSessionMachineTerminal,
  SessionMachineTransitionError,
  transitionSessionMachine,
  type SessionMachineEvent,
  type SessionMachineState,
  type SessionMachineStepResult,
} from "./machine-state";

export {
  activeSessionTurnId,
  assertSessionMachineInvariants,
  checkSessionMachineInvariants,
  checkSessionMachineTransitionInvariants,
  hasInflightSessionTurn,
  initialSessionMachineState,
  isSessionMachineTerminal,
  SESSION_MACHINE_EVENT_TYPES,
  SESSION_MACHINE_PHASES,
  SessionMachineTransitionError,
  transitionSessionMachine,
  type SessionMachineEffect,
  type SessionMachineEvent,
  type SessionMachineEventType,
  type SessionMachinePhaseName,
  type SessionMachineRejectionReason,
  type SessionMachineState,
  type SessionMachineStepResult,
} from "./machine-state";

/**
 * Pluggable harness — both CF and Node want the same Pi host loop
 * harness, but the machine doesn't import it directly so we keep the
 * package's dep graph small (no `@open-managed-agents/agent` dep).
 *
 * The shell wires this with:
 *   buildHarness: (agent) => resolveHarness(agent.harness)
 *   buildContext: () => HarnessContext  // model + tools + system + ...
 */
export interface HarnessRunFn {
  (ctx: unknown): Promise<void>;
}

export type SessionHarnessDisposeReason = "replace" | "shutdown" | "destroy";

export interface SessionHarness {
  run: HarnessRunFn;
  dispose?(reason: SessionHarnessDisposeReason): Promise<void>;
}

export interface SessionMachineDeps {
  sessionId: string;
  tenantId: string;

  /** Single shared adapter for I/O. */
  adapter: RuntimeAdapter;

  /** Per-session sandbox. Constructed by the shell so it can pick the
   *  backend (LocalSubprocess / E2B / Daytona / CloudflareSandbox) and
   *  inject sessionId-scoped paths.  */
  sandbox: SandboxPort;

  /** Look up the agent config. CF reads from a snapshot or the agents
   *  store; Node reads from agentsService. */
  loadAgent(agentId: string): Promise<AgentConfig | null>;

  /** Bind a memory store into the sandbox. Phase 2 keeps the loop in
   *  the shell to avoid pulling memory-store types into this package;
   *  the shell calls sandbox.mountMemoryStore directly via sandbox. */
  mountMemoryStores?(opts: { sandbox: SandboxPort }): Promise<void>;

  /** Mount /mnt/session/outputs/ into the sandbox. Per-session bound
   *  directory the agent uses to deliver final artefacts; the same path
   *  is exposed by the main worker via GET /v1/sessions/:id/outputs.
   *  Optional — sandboxes / hosts that don't support it skip silently. */
  mountSessionOutputs?(opts: { sandbox: SandboxPort }): Promise<void>;

  /** Build the LanguageModel for this turn. CF reads env from
   *  bindings; Node from process.env (and optionally a model card).
   *  May be async when the shell needs to look up credentials. */
  buildModel(agent: AgentConfig): LanguageModel | Promise<LanguageModel>;

  /** Build harness tools. The harness package owns the tool list; the
   *  machine doesn't know which tools exist, just hands the result to
   *  the harness. */
  buildTools(agent: AgentConfig, sandbox: SandboxPort): Promise<unknown>;

  /** Build the harness instance + context for one turn. The shell does
   *  this so the machine doesn't need a hard dep on
   *  `@open-managed-agents/agent`. The machine just calls run().
   *
   *  Async because shells often need to warm up state (e.g. read the
   *  event log into the harness's history cache) before harness.run
   *  reads from it. */
  buildHarness(agent: AgentConfig): SessionHarness;
  buildHarnessContext(input: {
    agent: AgentConfig;
    userMessage: UserMessageEvent;
    sandbox: SandboxPort;
    tools: unknown;
    model: LanguageModel;
  }): Promise<unknown>;

  /** Flush provider/filesystem state after harness children stop but before
   * the sandbox resource is destroyed. Hosts wire their checkpoint Port. */
  beforeSandboxDestroy?(): Promise<void>;

  /** Publish a synthetic event to the hub (e.g. session.error,
   *  session.status_idle on recovery). The shell wires this with the
   *  in-process or DO-level hub. */
  publish(event: SessionEvent): void;

  /** Logger. Defaults to console. */
  logger?: { warn: (msg: string, ctx?: unknown) => void; log: (msg: string) => void };
}

export class SessionStateMachine {
  private state: SessionMachineState = initialSessionMachineState();
  private activeHarness: { key: string; harness: SessionHarness } | null = null;
  private destroyPromise: Promise<void> | null = null;
  private logger: NonNullable<SessionMachineDeps["logger"]>;

  constructor(private deps: SessionMachineDeps) {
    this.logger = deps.logger ?? {
      warn: (msg, ctx) => console.warn(`[session ${deps.sessionId}] ${msg}`, ctx ?? ""),
      log: (msg) => console.log(`[session ${deps.sessionId}] ${msg}`),
    };
  }

  /** Read-only snapshot of the current explicit lifecycle FSM state. */
  getState(): SessionMachineState {
    return this.state;
  }

  /** Whether a turn is actively loading, starting, or running. Used by
   *  per-platform shells to decide whether to keep the alarm armed (CF),
   *  queue incoming user messages, or avoid overlapping turns. */
  hasInflightTurn(): boolean {
    return hasInflightSessionTurn(this.state);
  }

  /**
   * Drive one harness turn. loadAgent → beginTurn → harness.run → endTurn.
   *
   * Every lifecycle boundary advances through `transitionSessionMachine` with
   * a monotonic epoch fence so concurrent `destroy()` calls cannot resurrect a
   * destroyed session, leak `activeHarness`, or overwrite `"destroyed"` with
   * `"idle"`, and `beginTurn()` failures roll back cleanly to `"idle"`.
   *
   * Throws on illegal entry (already destroyed or overlapping turn) or on any
   * load/beginTurn/harness failure.
   */
  async runHarnessTurn(
    agentId: string,
    userMessage: UserMessageEvent,
    opts: {
      /** CMA coherent-turn steering (after-call): mid-run inputs absorbed
       *  into this turn at the next LLM/tool-call boundary. Wired onto the
       *  harness runtime when the shell's runtime does not already provide
       *  one. Absent → drain-after-idle fallback in the shell. */
      takeSteeringInputs?: () => Promise<SessionEvent[]>;
    } = {},
  ): Promise<void> {
    const loadStep = this.dispatch({ type: "begin_load_agent" });
    if (!loadStep.ok) {
      throw new SessionMachineTransitionError(
        this.state.phase,
        "begin_load_agent",
        loadStep.reason,
      );
    }
    const loadEpoch = loadStep.state.epoch;

    let agent: AgentConfig | null;
    try {
      agent = await this.deps.loadAgent(agentId);
    } catch (err) {
      this.dispatch({ type: "load_agent_failed", epoch: loadEpoch });
      throw err;
    }

    if (!agent) {
      const failStep = this.dispatch({ type: "load_agent_failed", epoch: loadEpoch });
      if (!failStep.ok && isSessionMachineTerminal(this.state)) {
        return;
      }
      throw new Error(`agent ${agentId} not found`);
    }

    const turnId = nanoid();
    const startStep = this.dispatch({
      type: "begin_turn",
      epoch: loadEpoch,
      turnId,
    });
    if (!startStep.ok) {
      if (startStep.reason === "session_destroyed") {
        return;
      }
      throw new SessionMachineTransitionError(
        this.state.phase,
        "begin_turn",
        startStep.reason,
      );
    }
    const startingEpoch = startStep.state.epoch;

    try {
      await this.deps.adapter.beginTurn(this.deps.sessionId, turnId);
    } catch (err) {
      this.dispatch({
        type: "begin_turn_failed",
        epoch: startingEpoch,
        turnId,
      });
      throw err;
    }

    const runningStep = this.dispatch({
      type: "turn_started",
      epoch: startingEpoch,
      turnId,
    });
    if (!runningStep.ok) {
      if (runningStep.reason === "session_destroyed") {
        // beginTurn() succeeded against storage while destroy() took over.
        // Wait for any in-flight destroy teardown to settle, then issue an
        // idempotent endTurn(..., "destroyed") so the row cannot remain
        // stuck in "running" and is never regressed to "idle".
        await this.destroyPromise?.catch(() => {});
        await this.deps.adapter.endTurn(this.deps.sessionId, turnId, "destroyed");
        return;
      }
      throw new SessionMachineTransitionError(
        this.state.phase,
        "turn_started",
        runningStep.reason,
      );
    }
    const runningEpoch = runningStep.state.epoch;
    this.deps.adapter.hintTurnInFlight?.(this.deps.sessionId, turnId);

    try {
      // Memory store mounts: optional adapter step, runs once per turn
      // so a session newly bound to a store picks it up on the next
      // user.message without restarting.
      if (this.deps.mountMemoryStores) {
        await this.deps.mountMemoryStores({ sandbox: this.deps.sandbox });
        if (!this.isActiveRunningTurn(runningEpoch, turnId)) return;
      }

      // /mnt/session/outputs/ mount. Idempotent on the supported adapters
      // (LocalSubprocess re-symlinks, CF re-mounts the R2 prefix), so
      // re-running per turn is safe and means the path is always present
      // for a fresh sandbox that warmed in this turn.
      if (this.deps.mountSessionOutputs) {
        await this.deps.mountSessionOutputs({ sandbox: this.deps.sandbox });
        if (!this.isActiveRunningTurn(runningEpoch, turnId)) return;
      }

      const tools = await this.deps.buildTools(agent, this.deps.sandbox);
      if (!this.isActiveRunningTurn(runningEpoch, turnId)) return;

      const model = await this.deps.buildModel(agent);
      if (!this.isActiveRunningTurn(runningEpoch, turnId)) return;

      const ctx = await this.deps.buildHarnessContext({
        agent,
        userMessage,
        sandbox: this.deps.sandbox,
        tools,
        model,
      });
      if (!this.isActiveRunningTurn(runningEpoch, turnId)) return;

      if (opts.takeSteeringInputs && ctx !== null && typeof ctx === "object") {
        const runtime = (ctx as { runtime?: { takeSteeringInputs?: unknown } }).runtime;
        if (runtime && typeof runtime === "object" && runtime.takeSteeringInputs === undefined) {
          runtime.takeSteeringInputs = opts.takeSteeringInputs;
        }
      }

      const harness = await this.resolveHarness(agent, runningEpoch, turnId);
      if (!harness) return;

      await harness.run(ctx);
    } finally {
      const finishStep = this.dispatch({
        type: "turn_finished",
        epoch: runningEpoch,
        turnId,
      });
      if (finishStep.ok) {
        for (const effect of finishStep.effects) {
          if (effect.type === "end_turn_idle") {
            await this.deps.adapter.endTurn(this.deps.sessionId, effect.turnId, "idle");
          }
        }
      }
    }
  }

  /**
   * Reconcile orphan turns. Reads sessions WHERE status='running',
   * filters out our own active turn, and runs recoverInterruptedState
   * for each. Recovery injects placeholder events into the event log so
   * the next user.message sees a clean tool-use bijection.
   *
   * Idempotent + safe to call repeatedly. No-op once destroying/destroyed.
   */
  async onWake(): Promise<void> {
    if (isSessionMachineTerminal(this.state)) return;
    const orphans = await this.deps.adapter.listOrphanTurns(this.deps.sessionId);
    for (const o of orphans) {
      if (isSessionMachineTerminal(this.state)) return;
      if (o.turn_id === activeSessionTurnId(this.state)) continue; // we own it
      await this.recoverOrphan(o);
    }
  }

  /**
   * Externally-driven destroy. The shell calls this on graceful
   * shutdown of a session (DELETE /v1/sessions/:id). Kills any
   * in-flight sandbox + flips status to 'destroyed'.
   *
   * Idempotent: concurrent callers share the single in-flight teardown
   * promise; subsequent calls after reaching `"destroyed"` are no-ops.
   */
  async destroy(): Promise<void> {
    const step = this.dispatch({ type: "request_destroy" });
    if (!step.ok) {
      throw new SessionMachineTransitionError(
        this.state.phase,
        "request_destroy",
        step.reason,
      );
    }
    for (const effect of step.effects) {
      if (effect.type === "await_destroy") {
        await this.destroyPromise;
        return;
      }
      if (effect.type === "release_and_destroy") {
        const promise = this.performDestroy(effect.epoch, effect.interruptedTurnId);
        this.destroyPromise = promise;
        await promise;
        return;
      }
    }
  }

  /** Process/isolate shutdown without changing the durable session state.
   * Stateful harness children are released before the sandbox resource so
   * protocol close/cancel can still use the live transport. */
  async shutdown(): Promise<void> {
    if (this.state.phase === "destroying") {
      await this.destroyPromise;
      return;
    }
    if (this.state.phase === "destroyed") {
      return;
    }
    await this.releaseSandbox("shutdown");
  }

  // ── helpers ─────────────────────────────────────────────────────────

  private dispatch(event: SessionMachineEvent): SessionMachineStepResult {
    const result = transitionSessionMachine(this.state, event);
    if (result.ok) {
      assertSessionMachineInvariants(result.state, `session ${this.deps.sessionId}`);
      this.state = result.state;
    }
    return result;
  }

  private isActiveRunningTurn(runningEpoch: number, turnId: TurnId): boolean {
    return (
      this.state.phase === "running" &&
      this.state.epoch === runningEpoch &&
      this.state.turnId === turnId
    );
  }

  private async performDestroy(
    destroyingEpoch: number,
    interruptedTurnId: TurnId | null,
  ): Promise<void> {
    try {
      await this.releaseSandbox("destroy");
      await this.deps.adapter.endTurn(
        this.deps.sessionId,
        interruptedTurnId ?? "",
        "destroyed",
      );
    } finally {
      this.dispatch({ type: "destroy_completed", epoch: destroyingEpoch });
      this.destroyPromise = null;
    }
  }

  private async resolveHarness(
    agent: AgentConfig,
    runningEpoch: number,
    turnId: TurnId,
  ): Promise<SessionHarness | null> {
    const key = `${agent.id}:${agent.version}:${agent.harness ?? "default"}`;
    if (this.activeHarness?.key === key) {
      const attachCheck = this.dispatch({
        type: "attach_harness",
        epoch: runningEpoch,
        turnId,
      });
      return attachCheck.ok ? this.activeHarness.harness : null;
    }
    await this.disposeHarness("replace");
    const attachStep = this.dispatch({
      type: "attach_harness",
      epoch: runningEpoch,
      turnId,
    });
    if (!attachStep.ok) return null;
    const harness = this.deps.buildHarness(agent);
    this.activeHarness = { key, harness };
    return harness;
  }

  private async disposeHarness(reason: SessionHarnessDisposeReason): Promise<void> {
    const active = this.activeHarness;
    this.activeHarness = null;
    try {
      await active?.harness.dispose?.(reason);
    } catch (err) {
      this.logger.warn(`harness dispose failed: ${(err as Error).message}`);
    }
  }

  private async releaseSandbox(reason: "shutdown" | "destroy"): Promise<void> {
    await this.disposeHarness(reason);
    try {
      await this.deps.beforeSandboxDestroy?.();
    } catch (err) {
      this.logger.warn(`sandbox checkpoint failed: ${(err as Error).message}`);
    }
    try {
      if (this.deps.sandbox.destroy) await this.deps.sandbox.destroy();
    } catch (err) {
      this.logger.warn(`sandbox destroy failed: ${(err as Error).message}`);
    }
  }

  private async recoverOrphan(o: OrphanTurn): Promise<void> {
    if (isSessionMachineTerminal(this.state)) return;
    this.logger.warn(
      `recovering orphan turn ${o.turn_id} (started ${
        Date.now() - o.turn_started_at
      }ms ago)`,
    );

    // recoverInterruptedState wants an EventLogRepo with sync getEvents
    // — same contract the CF DO uses. The adapter's eventLog satisfies
    // it on both platforms (SqlEventLog implements the async surface,
    // and we serve the sync requirement via the same in-memory cache
    // the harness already uses... but here on cold start we don't have
    // a cache). The shell's `publish` is for warning broadcast; the
    // recovery-injected events themselves go through eventLog.append.

    // Read the event log into a synchronous snapshot (recovery is pure;
    // it just needs the array). We cast the SQL-backed log to the sync
    // shape with a wrapper.
    const allEvents = await (
      this.deps.adapter.eventLog as unknown as {
        getEventsAsync(): Promise<SessionEvent[]>;
      }
    ).getEventsAsync();
    if (isSessionMachineTerminal(this.state)) return;

    const syncLog: Pick<typeof this.deps.adapter.eventLog, "append" | "getEvents"> = {
      append: (event: SessionEvent) => this.deps.adapter.eventLog.append(event),
      getEvents: () => allEvents,
    };

    const report = await recoverInterruptedState(
      this.deps.adapter.streams,
      syncLog,
    );
    if (isSessionMachineTerminal(this.state)) return;

    // Broadcast warnings so live SSE subscribers see what happened.
    for (const w of report.warnings) {
      this.deps.publish({
        type: "session.warning",
        source: w.source,
        message: w.message,
        ...w.details,
      } as unknown as SessionEvent);
    }

    // Mark the orphaned turn done so subsequent listOrphanTurns calls
    // don't re-trigger recovery.
    await this.deps.adapter.endTurn(this.deps.sessionId, o.turn_id, "idle");
  }
}
