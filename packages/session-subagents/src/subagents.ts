// Session subagents: child threads that share the parent's sandbox and
// execution fence, each with its own conversation.
//
// Domain package (#545 §0.7). Lifecycle, concurrency accounting, FIFO queue
// delivery, fact-log replay, and parent-abort invariants (`INV-S10`, `INV-L7`)
// are driven by `@open-managed-agents/session-fsm/subagent`; this class executes
// the durable event, thread-store, turn-runner, and AbortController side effects.

import {
  canResumeSubagent,
  canSendSubagentMessage,
  initialSubagentPoolState,
  stepSubagentPool,
  type SubagentChildRecord,
  type SubagentPoolEffect,
  type SubagentPoolInput,
  type SubagentPoolRejectionReason,
  type SubagentPoolState,
} from "@open-managed-agents/session-fsm/subagent";

export type SubagentStatus =
  | "idle"
  | "running"
  | "completed"
  | "interrupted"
  | "closed"
  | "failed";

export interface SubagentState {
  threadId: string;
  status: SubagentStatus;
  /** Text of the child's last agent message. */
  output?: string;
}

export interface CreateSubagent {
  agentId?: string;
  name?: string;
  instructions?: string;
  message?: string;
  parentToolUseId?: string;
}

export interface SubagentControl {
  create(input: CreateSubagent): Promise<SubagentState>;
  send(input: { threadId: string; message: string }): Promise<SubagentState>;
  wait(input: { threadIds: string[]; timeoutMs?: number }): Promise<{ subagents: SubagentState[]; timedOut: boolean }>;
  interrupt(input: { threadId: string }): Promise<SubagentState>;
  close(input: { threadId: string }): Promise<SubagentState>;
  resume(input: { threadId: string; message?: string }): Promise<SubagentState>;
}

/** A child thread record: identity, lineage and the pinned agent snapshot. */
export interface SubagentThread<Agent> {
  id: string;
  parentThreadId: string;
  agentId: string;
  agentName: string;
  agent: Agent;
  archived: boolean;
}

/** Native thread storage owns identity and the immutable agent snapshot. */
export interface SubagentThreadStorePort<Agent> {
  insert(thread: SubagentThread<Agent>): Promise<SubagentThread<Agent>>;
  find(threadId: string): Promise<SubagentThread<Agent> | null>;
}

/** Thread-relevant facts read back from the Session event log on restore. */
export type SubagentFact =
  | { type: "message_sent"; id: string; toThreadId: string; text: string }
  | { type: "message_received"; threadId: string; fromMessageId: string | null }
  | { type: "running"; threadId: string }
  | { type: "idle"; threadId: string; interrupted: boolean }
  | { type: "error"; threadId: string }
  | { type: "terminated"; threadId: string }
  | { type: "agent_message"; threadId: string; text: string };

export interface SubagentFactsPort {
  /** Facts committed before this orchestrator started, in log order. */
  facts(): readonly SubagentFact[];
}

/** Official thread events (#545 §0.7); each platform encodes them on the wire. */
export type SubagentEvent<Agent> =
  | {
      type: "thread_created";
      thread: SubagentThread<Agent>;
      parentToolUseId?: string;
      instructions?: string;
    }
  | {
      type: "message_sent";
      id: string;
      fromThreadId: string;
      toThreadId: string;
      toAgentName: string;
      text: string;
    }
  | {
      type: "message_received";
      threadId: string;
      fromThreadId: string;
      fromAgentName: string;
      fromMessageId: string;
      text: string;
    }
  | { type: "thread_running"; threadId: string; agentName: string }
  | {
      type: "thread_idle";
      threadId: string;
      agentName: string;
      stopReason: "end_turn" | "retries_exhausted" | "budget_reached";
      interrupted: boolean;
    }
  | { type: "thread_error"; threadId: string; message: string }
  | { type: "thread_terminated"; threadId: string; agentName: string };

/** Ordered, durable event sink. Resolves once the event is committed. */
export interface SubagentEventsPort<Agent> {
  emit(event: SubagentEvent<Agent>): Promise<void>;
}

export interface SubagentTurnInput<Agent> {
  thread: SubagentThread<Agent>;
  /** The delivered input message, when the turn starts from one. */
  message?: { id: string; text: string };
  abortSignal: AbortSignal;
  /** The turn's own controller, for platform interrupt routing by thread. */
  abortController: AbortController;
}

export interface SubagentTurnResult {
  /** Actual child stop, not inferred from the parent's final state. */
  stopReason?: "end_turn" | "budget_reached";
  /** Text of each agent message the turn produced, in order. */
  agentMessages: string[];
}

/** Runs one child harness turn on the shared sandbox. Throws on failure. */
export interface SubagentTurnRunnerPort<Agent> {
  run(input: SubagentTurnInput<Agent>): Promise<SubagentTurnResult>;
}

export interface SubagentAdmissionPort<Agent> {
  /** Throws to deny a child thread start. */
  admit(input: { agent: Agent }): Promise<void>;
}

export interface SessionSubagentsDependencies<Agent> {
  parentThreadId: string;
  parentAgentName: string;
  /** The parent execution's signal; children never outlive it. */
  abortSignal: AbortSignal;
  /** Running children allowed at once (default 8). */
  maxConcurrentSubagents?: number;
  /** Resolve the child agent snapshot; throws on roster/policy rejection. */
  resolveAgent(request: CreateSubagent): Promise<{ agentId: string; agent: Agent; agentName: string }>;
  threads: SubagentThreadStorePort<Agent>;
  events: SubagentEventsPort<Agent>;
  facts?: SubagentFactsPort;
  turns: SubagentTurnRunnerPort<Agent>;
  admission?: SubagentAdmissionPort<Agent>;
  ids: { threadId(): string; messageId(): string };
  timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
}

interface ChildRuntime<Agent> {
  thread: SubagentThread<Agent>;
  controller?: AbortController;
  running?: Promise<void>;
}

export const NO_SUBAGENT_OUTPUT = "(sub-agent produced no text output)";

/**
 * A turn-local execution owner backed by the Session's native threads and
 * events. Child work never escapes the parent's execution.
 */
export class SessionSubagents<Agent> implements SubagentControl {
  private pool: SubagentPoolState;
  private readonly children = new Map<string, ChildRuntime<Agent>>();
  private readonly loads = new Map<string, Promise<ChildRuntime<Agent>>>();
  private readonly facts: SubagentFact[];
  private mutations: Promise<void> = Promise.resolve();

  constructor(private readonly deps: SessionSubagentsDependencies<Agent>) {
    this.pool = initialSubagentPoolState(deps.maxConcurrentSubagents ?? 8);
    this.facts = [...(deps.facts?.facts() ?? [])];
    if (deps.abortSignal.aborted) {
      this.syncParentAbort();
    } else {
      deps.abortSignal.addEventListener("abort", () => {
        this.syncParentAbort();
      }, { once: true });
    }
  }

  /** Run one child to completion and return its final text (`call_agent_*`). */
  async delegate(input: { agentId: string; message: string }): Promise<string> {
    const child = await this.create({ agentId: input.agentId, message: input.message });
    const result = (await this.wait({ threadIds: [child.threadId] })).subagents[0]!;
    if (result.status === "failed") {
      const cause = this.pool.children.get(child.threadId)?.error;
      throw new Error(`Subagent ${child.threadId} failed${cause ? `: ${cause}` : ""}`);
    }
    return result.output || NO_SUBAGENT_OUTPUT;
  }

  create(request: CreateSubagent): Promise<SubagentState> {
    return this.mutate(() => this.createChild(request));
  }

  send(input: { threadId: string; message: string }): Promise<SubagentState> {
    return this.mutate(() => this.sendMessage(input));
  }

  async wait(input: { threadIds: string[]; timeoutMs?: number }): Promise<{ subagents: SubagentState[]; timedOut: boolean }> {
    this.assertActive();
    if (input.threadIds.length === 0) throw new Error("At least one subagent is required");
    if (input.timeoutMs !== undefined && (!Number.isFinite(input.timeoutMs) || input.timeoutMs < 0)) {
      throw new Error("Subagent wait timeout must be non-negative");
    }
    const runtimes = await Promise.all(input.threadIds.map((id) => this.child(id)));
    let timedOut = false;
    if (runtimes.every((runtime) => runtime.running !== undefined)) {
      const timers = this.deps.timers ?? globalThis;
      let timer: unknown;
      try {
        const waits = runtimes.map((runtime) => runtime.running!);
        const timeoutMs = input.timeoutMs;
        if (timeoutMs !== undefined) {
          waits.push(new Promise<void>((resolve) => {
            timer = timers.setTimeout(() => { timedOut = true; resolve(); }, timeoutMs);
          }));
        }
        await Promise.race(waits);
      } finally {
        if (timer !== undefined) timers.clearTimeout(timer as never);
      }
    }
    return { subagents: runtimes.map((runtime) => this.snapshot(runtime.thread.id)), timedOut };
  }

  interrupt(input: { threadId: string }): Promise<SubagentState> {
    return this.mutate(() => {
      this.assertActive();
      return this.interruptChild(input);
    });
  }

  close(input: { threadId: string }): Promise<SubagentState> {
    return this.mutate(() => {
      this.assertActive();
      return this.closeChild(input);
    });
  }

  resume(input: { threadId: string; message?: string }): Promise<SubagentState> {
    return this.mutate(() => this.resumeChild(input));
  }

  /** Settle every queued operation and running child. */
  async drain(): Promise<void> {
    await this.mutations;
    await Promise.all([...this.children.values()].map((runtime) => runtime.running));
  }

  /** The application already archived the thread; only a live child stops. */
  async archiveThread(threadId: string): Promise<void> {
    if (!this.children.has(threadId)) return;
    await this.mutate(() => this.closeChild({ threadId }));
  }

  /** The abort controller of a running child (platform interrupt routing). */
  activeAbortController(threadId: string): AbortController | undefined {
    return this.children.get(threadId)?.controller;
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    // `await` subscribes to the operation's promise at once: an operation that
    // rejects before its first await (assertActive / assertCapacity) is never
    // an unhandled rejection, which workerd reports even when handled later.
    const result = this.mutations.then(async () => await operation());
    this.mutations = result.then(() => undefined, () => undefined);
    return result;
  }

  private assertActive(): void {
    if (this.deps.abortSignal.aborted) {
      this.syncParentAbort();
      this.deps.abortSignal.throwIfAborted();
    }
  }

  private syncParentAbort(): void {
    const res = stepSubagentPool(this.pool, { type: "parent_abort" });
    if (!res.ok) return;
    this.pool = res.state;
    for (const effect of res.effects) {
      if (effect.type === "abort_turn") {
        this.children.get(effect.threadId)?.controller?.abort(this.deps.abortSignal.reason);
      }
    }
  }

  private throwRejection(reason: SubagentPoolRejectionReason, threadId?: string): never {
    if (reason === "parent_aborted") {
      this.assertActive();
      throw new Error("Parent execution aborted");
    }
    if (reason === "concurrency_limit_reached") {
      throw new Error("Subagent concurrency limit reached");
    }
    if (reason === "closed") {
      throw new Error(`Subagent ${threadId} is closed; resume it before sending input`);
    }
    if (reason === "not_found") {
      throw new Error(`Subagent ${threadId} was not found under the current parent`);
    }
    throw new Error(`Subagent transition rejected (${reason})`);
  }

  private stepOrThrow(input: SubagentPoolInput, threadId?: string): readonly SubagentPoolEffect[] {
    const res = stepSubagentPool(this.pool, input);
    if (!res.ok) this.throwRejection(res.reason, threadId);
    this.pool = res.state;
    return res.effects;
  }

  private record(threadId: string): SubagentChildRecord {
    const child = this.pool.children.get(threadId);
    if (!child) throw new Error(`Subagent ${threadId} was not found under the current parent`);
    return child;
  }

  private snapshot(threadId: string): SubagentState {
    const child = this.record(threadId);
    return {
      threadId: child.threadId,
      status: child.status,
      ...(child.output !== undefined && { output: child.output }),
    };
  }

  private async emit(event: SubagentEvent<Agent>): Promise<void> {
    await this.deps.events.emit(event);
    const fact = factOf(event);
    if (fact !== null) this.facts.push(fact);
  }

  private async runEffects(effects: readonly SubagentPoolEffect[]): Promise<void> {
    for (const effect of effects) {
      const runtime = this.children.get(effect.threadId);
      switch (effect.type) {
        case "abort_turn":
          runtime?.controller?.abort();
          break;
        case "start_turn":
          if (runtime) this.launchTurnLoop(runtime);
          break;
        case "emit_thread_error":
          await this.emit({
            type: "thread_error",
            threadId: effect.threadId,
            message: effect.message,
          });
          break;
        case "emit_thread_idle":
          if (runtime) {
            await this.emit({
              type: "thread_idle",
              threadId: effect.threadId,
              agentName: runtime.thread.agentName,
              stopReason: effect.stopReason,
              interrupted: effect.interrupted,
            });
          }
          break;
        case "emit_thread_terminated":
          if (runtime) {
            await this.emit({
              type: "thread_terminated",
              threadId: effect.threadId,
              agentName: runtime.thread.agentName,
            });
          }
          break;
      }
    }
  }

  private async createChild(request: CreateSubagent): Promise<SubagentState> {
    this.assertActive();
    this.stepOrThrow({ type: "create_begin" });
    let committed = false;
    try {
      const resolved = await this.deps.resolveAgent(request);
      await this.deps.admission?.admit({ agent: resolved.agent });
      this.assertActive();
      const thread = await this.deps.threads.insert({
        id: this.deps.ids.threadId(),
        parentThreadId: this.deps.parentThreadId,
        agentId: resolved.agentId,
        agentName: resolved.agentName,
        agent: resolved.agent,
        archived: false,
      });
      this.assertActive();
      this.stepOrThrow({ type: "create_commit", threadId: thread.id }, thread.id);
      committed = true;
      const runtime: ChildRuntime<Agent> = { thread };
      this.children.set(thread.id, runtime);
      await this.emit({
        type: "thread_created",
        thread,
        ...(request.parentToolUseId !== undefined && { parentToolUseId: request.parentToolUseId }),
        ...(request.instructions !== undefined && { instructions: request.instructions }),
      });
      if (request.message !== undefined) {
        const message = await this.emitMessage(runtime, request.message);
        const effects = this.stepOrThrow({ type: "send", threadId: thread.id, message }, thread.id);
        await this.runEffects(effects);
      }
      return this.snapshot(thread.id);
    } finally {
      if (!committed) {
        const aborted = stepSubagentPool(this.pool, { type: "create_abort" });
        if (aborted.ok) this.pool = aborted.state;
      }
    }
  }

  private child(threadId: string): Promise<ChildRuntime<Agent>> {
    const existing = this.children.get(threadId);
    if (existing !== undefined) return Promise.resolve(existing);
    const pending = this.loads.get(threadId);
    if (pending !== undefined) return pending;
    const load = this.loadChild(threadId);
    this.loads.set(threadId, load);
    void load.finally(() => this.loads.delete(threadId)).catch(() => undefined);
    return load;
  }

  private async loadChild(threadId: string): Promise<ChildRuntime<Agent>> {
    const thread = await this.deps.threads.find(threadId);
    if (thread === null || thread.parentThreadId !== this.deps.parentThreadId) {
      throw new Error(`Subagent ${threadId} was not found under the current parent`);
    }
    if (thread.archived) throw new Error(`Subagent ${threadId} is archived`);
    this.stepOrThrow({ type: "restore", threadId, facts: this.facts }, threadId);
    const runtime: ChildRuntime<Agent> = { thread };
    this.children.set(threadId, runtime);
    return runtime;
  }

  private async sendMessage(input: { threadId: string; message: string }): Promise<SubagentState> {
    this.assertActive();
    const runtime = await this.child(input.threadId);
    const admission = canSendSubagentMessage(this.pool, input.threadId);
    if (!admission.ok) this.throwRejection(admission.reason, input.threadId);
    const message = await this.emitMessage(runtime, input.message);
    const effects = this.stepOrThrow({ type: "send", threadId: input.threadId, message }, input.threadId);
    await this.runEffects(effects);
    return this.snapshot(input.threadId);
  }

  private async emitMessage(runtime: ChildRuntime<Agent>, text: string): Promise<{ id: string; text: string }> {
    const id = this.deps.ids.messageId();
    await this.emit({
      type: "message_sent",
      id,
      fromThreadId: this.deps.parentThreadId,
      toThreadId: runtime.thread.id,
      toAgentName: runtime.thread.agentName,
      text,
    });
    return { id, text };
  }

  private launchTurnLoop(runtime: ChildRuntime<Agent>): void {
    this.assertActive();
    const threadId = runtime.thread.id;
    const parent = this.deps.abortSignal;

    const runTurn = async (): Promise<void> => {
      const controller = new AbortController();
      runtime.controller = controller;
      const abortFromParent = () => controller.abort(parent.reason);
      parent.addEventListener("abort", abortFromParent, { once: true });
      let pendingEffects: readonly SubagentPoolEffect[] = [];

      try {
        const message = this.record(threadId).pending[0];
        if (message !== undefined) {
          await this.emit({
            type: "message_received",
            threadId,
            fromThreadId: this.deps.parentThreadId,
            fromAgentName: this.deps.parentAgentName,
            fromMessageId: message.id,
            text: message.text,
          });
          this.stepOrThrow({ type: "turn_message_delivered", threadId, messageId: message.id }, threadId);
        }
        await this.emit({ type: "thread_running", threadId, agentName: runtime.thread.agentName });
        controller.signal.throwIfAborted();
        const result = await this.deps.turns.run({
          thread: runtime.thread,
          ...(message !== undefined && { message }),
          abortSignal: controller.signal,
          abortController: controller,
        });
        for (const text of result.agentMessages) {
          this.facts.push({ type: "agent_message", threadId, text });
        }
        const lastAgentMessage = result.agentMessages.at(-1);
        pendingEffects = this.stepOrThrow(
          {
            type: "turn_completed",
            threadId,
            stopReason: result.stopReason ?? "end_turn",
            aborted: controller.signal.aborted,
            ...(lastAgentMessage !== undefined ? { lastAgentMessage } : {}),
            parentAborted: parent.aborted,
          },
          threadId,
        );
      } catch (error) {
        const aborted = controller.signal.aborted;
        const errorMessage = aborted ? undefined : (error instanceof Error ? error.message : String(error));
        pendingEffects = this.stepOrThrow(
          {
            type: "turn_failed",
            threadId,
            aborted,
            ...(errorMessage !== undefined ? { errorMessage } : {}),
            parentAborted: parent.aborted,
          },
          threadId,
        );
      } finally {
        parent.removeEventListener("abort", abortFromParent);
        try {
          await this.runEffects(pendingEffects);
        } finally {
          runtime.controller = undefined;
        }
      }
    };

    runtime.running = (async () => {
      while (true) {
        await runTurn();
        const child = this.record(threadId);
        if (!child.activeTurn) break;
        if (child.paused || parent.aborted) {
          this.stepOrThrow({ type: "turn_yield_paused", threadId, parentAborted: parent.aborted }, threadId);
          break;
        }
      }
    })().finally(() => { runtime.running = undefined; });

    // A child failure is returned through its status. Persistence failures
    // still reach the parent's drain barrier, without an unhandled rejection.
    void runtime.running.catch(() => undefined);
  }

  private async interruptChild(input: { threadId: string }): Promise<SubagentState> {
    const runtime = await this.child(input.threadId);
    const effects = this.stepOrThrow({ type: "interrupt", threadId: input.threadId }, input.threadId);
    await this.runEffects(effects);
    await runtime.running;
    return this.snapshot(input.threadId);
  }

  private async closeChild(input: { threadId: string }): Promise<SubagentState> {
    await this.interruptChild(input);
    const effects = this.stepOrThrow({ type: "close", threadId: input.threadId }, input.threadId);
    await this.runEffects(effects);
    return this.snapshot(input.threadId);
  }

  private async resumeChild(input: { threadId: string; message?: string }): Promise<SubagentState> {
    this.assertActive();
    const runtime = await this.child(input.threadId);
    const admission = canResumeSubagent(this.pool, input.threadId, input.message !== undefined);
    if (!admission.ok) this.throwRejection(admission.reason, input.threadId);
    const message = input.message !== undefined ? await this.emitMessage(runtime, input.message) : undefined;
    const effects = this.stepOrThrow(
      {
        type: "resume",
        threadId: input.threadId,
        ...(message !== undefined ? { message } : {}),
      },
      input.threadId,
    );
    await this.runEffects(effects);
    return this.snapshot(input.threadId);
  }
}

function factOf<Agent>(event: SubagentEvent<Agent>): SubagentFact | null {
  switch (event.type) {
    case "message_sent":
      return { type: "message_sent", id: event.id, toThreadId: event.toThreadId, text: event.text };
    case "message_received":
      return { type: "message_received", threadId: event.threadId, fromMessageId: event.fromMessageId };
    case "thread_running":
      return { type: "running", threadId: event.threadId };
    case "thread_idle":
      return { type: "idle", threadId: event.threadId, interrupted: event.interrupted };
    case "thread_error":
      return { type: "error", threadId: event.threadId };
    case "thread_terminated":
      return { type: "terminated", threadId: event.threadId };
    case "thread_created":
      return null;
  }
}
