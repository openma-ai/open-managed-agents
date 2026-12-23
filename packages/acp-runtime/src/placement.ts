import { SandboxGoneError } from "@open-managed-agents/sandbox";
import type { SandboxDuplexProcessPort } from "@open-managed-agents/sandbox";
import type {
  AcpRuntime,
  AcpSession,
  ChildHandle,
  SessionOptions,
  Spawner,
} from "@openma/common/acp-runtime";

import { AcpRuntimeImpl } from "./runtime.js";
import { SandboxSpawner, sandboxAcpTransportError, awaitSandboxAcpTransportError } from "./spawners/sandbox.js";

/** Runtime placement is a composition decision, not a second ACP runtime.
 * Both branches construct the same AcpRuntimeImpl and therefore share ACP
 * negotiation, lifecycle, prompt streaming, cancellation, and restart logic. */
export type AcpRuntimePlacement =
  | {
      type: "local";
      /** Injected by a Node/desktop composition root so this cross-platform
       * module never imports node:child_process into a Worker bundle. */
      spawner: Spawner;
    }
  | {
      type: "sandbox";
      sandbox: SandboxDuplexProcessPort;
    };

export interface AcpRuntimeLifecycleOptions {
  /** Maximum time an ACP child may keep a prompt open after cancel. The
   * process is hard-killed when it fails to stop cooperatively. */
  cancelGraceMs?: number;
}

export class AcpPromptCancellationTimeoutError extends Error {
  override readonly name = "AcpPromptCancellationTimeoutError";

  constructor(readonly cancelGraceMs: number) {
    super(`ACP prompt did not stop within ${cancelGraceMs}ms after cancellation`);
  }
}

export function createAcpRuntime(
  placement: AcpRuntimePlacement,
  lifecycle: AcpRuntimeLifecycleOptions = {},
): AcpRuntime {
  const spawner = placement.type === "local"
    ? placement.spawner
    : new SandboxSpawner(placement.sandbox);
  return new PlacementAcpRuntime(spawner, lifecycle.cancelGraceMs ?? 2_000);
}

/**
 * The shared ACP session owns the protocol connection, while placement owns
 * the child-process lifecycle. Keeping the child exit signal at this boundary
 * makes `AcpSession.isAlive()` truthful without forking the common protocol
 * implementation for Node and sandbox runtimes.
 */
class PlacementAcpRuntime implements AcpRuntime {
  constructor(
    private readonly spawner: Spawner,
    private readonly cancelGraceMs: number,
  ) {
    if (!Number.isFinite(cancelGraceMs) || cancelGraceMs < 0) {
      throw new TypeError("ACP cancelGraceMs must be a non-negative number");
    }
  }

  async start(options: SessionOptions): Promise<AcpSession> {
    // Placement owns the turn deadline. The common engine also implements
    // perTurnTimeoutMs, but it ends the stream on its own timer without proving
    // the child stopped, which would bypass the SIGKILL escalation below.
    const { perTurnTimeoutMs, ...engineOptions } = options;
    let child: ChildHandle | undefined;
    const runtime = new AcpRuntimeImpl({
      spawn: async (spec) => {
        if (child) {
          throw new Error("ACP runtime attempted to spawn more than one child for a session");
        }
        child = await this.spawner.spawn(spec);
        // The protocol engine consumes stdout only. Always drain diagnostics:
        // bridge transports multiplex stderr and stdout on one SSE reader, so
        // an unread stderr write otherwise blocks the next protocol response.
        // Do not log raw diagnostics (they can contain provider configuration).
        // Reader acquisition is a startup boundary: a reused/locked transport
        // must reject start, not escape through a detached async rejection.
        let reader: ReadableStreamDefaultReader<Uint8Array>;
        try { reader = child.stderr.getReader(); }
        catch (error) {
          await child.kill("SIGTERM").catch(() => undefined);
          throw error;
        }
        void (async () => {
          try { while (!(await reader.read()).done) { /* diagnostic bytes are not protocol */ } }
          catch { /* stdout/exit observers retain the authoritative failure */ }
          finally { reader.releaseLock(); }
        })();
        // The common engine's diagnostic observer assumes exit never rejects.
        // A transport failure is no exit result: leave that observer pending,
        // while placement retains the ORIGINAL rejection for liveness and the
        // disposal barrier below. Never turn lost observation into success.
        return { ...child, exited: child.exited.catch(() => new Promise<never>(() => {})) };
      },
    });
    let session: AcpSession;
    try { session = await runtime.start(engineOptions); }
    catch (error) {
      if (!child) throw error;
      // Common requests SIGTERM on failed initialization, but returns no
      // session to supervise. Still require the original child's exit.
      const failure = await awaitSandboxAcpTransportError(child) ?? error;
      if (failure instanceof SandboxGoneError) throw failure;
      await supervisedDispose(child, this.cancelGraceMs);
      throw failure;
    }
    if (!child) {
      await session.dispose().catch(() => undefined);
      throw new Error("ACP runtime initialized without a child process");
    }
    const supervised = withChildLiveness(session, child, this.cancelGraceMs, perTurnTimeoutMs);
    // Common filters unsupported remote transports during session/new. A
    // successfully started child therefore does not prove configured tools
    // survived negotiation. Refuse before any prompt instead of silently
    // running with a smaller tool set. Stdio is baseline ACP support.
    for (const transport of ["http"] as const) {
      if (options.mcpServers?.some(server => "type" in server && server.type === transport)
        && session.agentCapabilities.mcpCapabilities?.[transport] !== true) {
        await supervised.dispose();
        throw new Error(`ACP agent does not declare mcpCapabilities.${transport}=true; refusing to run a Session with ${transport.toUpperCase()} MCP servers`);
      }
    }
    return supervised;
  }
}

function withChildLiveness(
  session: AcpSession,
  child: ChildHandle,
  cancelGraceMs: number,
  perTurnTimeoutMs: number | undefined,
): AcpSession {
  const liveness = { alive: true };
  let disposal: Promise<void> | null = null;
  void child.exited.then(
    () => { liveness.alive = false; },
    () => { liveness.alive = false; },
  );

  return new Proxy(session, {
    get(target, property) {
      if (property === "options") {
        return perTurnTimeoutMs === undefined
          ? target.options
          : { ...target.options, perTurnTimeoutMs };
      }
      if (property === "isAlive") {
        return () => liveness.alive && target.isAlive();
      }
      if (property === "prompt") {
        return (
          input: Parameters<AcpSession["prompt"]>[0],
          options?: Parameters<AcpSession["prompt"]>[1],
        ) => supervisedPrompt(
          target,
          child,
          input,
          options,
          cancelGraceMs,
          perTurnTimeoutMs,
          () => { liveness.alive = false; },
        );
      }
      if (property === "dispose") {
        return () => {
          disposal ??= supervisedDispose(
            child,
            cancelGraceMs,
            target,
            () => { liveness.alive = false; },
          );
          return disposal;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function supervisedDispose(
  child: ChildHandle,
  cancelGraceMs: number,
  session?: AcpSession,
  markDead?: () => void,
): Promise<void> {
  const transportError = sandboxAcpTransportError(child);
  if (transportError instanceof SandboxGoneError) throw transportError;
  // Protocol close/kill acknowledgement does not prove process exit. Native
  // state may only be captured or deleted after the child exit signal settles.
  const startedAt = Date.now();
  let exitCause: unknown;
  const observedExit = child.exited.catch(cause => { exitCause = cause; throw cause; });
  void session?.dispose().catch(() => undefined);
  const exited = await finishesWithin(observedExit, cancelGraceMs);
  markDead?.();
  if (exited) return;
  let killCause: unknown;
  const stopped = Promise.all([
    child.kill("SIGKILL").catch(cause => { killCause = cause; throw cause; }),
    observedExit,
  ]);
  if (!await finishesWithin(stopped, 2_000)) {
    const confirmed = await awaitSandboxAcpTransportError(child);
    if (confirmed instanceof SandboxGoneError) throw confirmed;
    throw Object.assign(new Error(
      "ACP child exit was not confirmed after SIGKILL (confirmation window 2000ms); native state must only be captured or deleted after confirmation",
      { cause: exitCause ?? killCause },
    ), {
      phase: "cleanup_failed",
      acpSessionId: session?.acpSessionId,
      startedAt: new Date(startedAt).toISOString(),
      elapsedMs: Date.now() - startedAt,
    });
  }
}

async function finishesWithin(operation: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation.then(() => true, () => false),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Stream the underlying prompt while independently supervising its child.
 * The common ACP engine sends session/cancel on abort; placement owns the
 * escalation because it is the only layer with a real process handle. */
async function* supervisedPrompt(
  session: AcpSession,
  child: ChildHandle,
  input: Parameters<AcpSession["prompt"]>[0],
  options: Parameters<AcpSession["prompt"]>[1],
  cancelGraceMs: number,
  turnTimeoutMs: number | undefined,
  markDead: () => void,
): AsyncIterable<unknown> {
  const turnController = new AbortController();
  const forwardAbort = () => turnController.abort(options?.abortSignal?.reason);
  if (options?.abortSignal?.aborted) forwardAbort();
  else options?.abortSignal?.addEventListener("abort", forwardAbort, { once: true });

  let deadlineError: Error | undefined;
  const timeout = turnTimeoutMs === undefined
    ? undefined
    : setTimeout(
        () => {
          deadlineError = Object.assign(new Error(`ACP prompt exceeded its ${turnTimeoutMs}ms turn deadline`), { name: "AcpTurnTimeoutError" });
          turnController.abort(deadlineError);
        },
        turnTimeoutMs,
      );

  let settled = false;
  let escalationTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectEscalation!: (error: AcpPromptCancellationTimeoutError) => void;
  const escalation = new Promise<never>((_resolve, reject) => {
    rejectEscalation = reject;
  });
  const escalate = () => {
    escalationTimer = setTimeout(() => {
      if (settled) return;
      markDead();
      void child.kill("SIGKILL").catch(() => undefined);
      rejectEscalation(new AcpPromptCancellationTimeoutError(cancelGraceMs));
    }, cancelGraceMs);
  };
  turnController.signal.addEventListener("abort", escalate, { once: true });

  const iterator = session.prompt(input, {
    ...options,
    abortSignal: turnController.signal,
  })[Symbol.asyncIterator]();
  let completed = false;
  let escalated = false;
  try {
    while (true) {
      const next = iterator.next();
      let item: IteratorResult<unknown>;
      try {
        item = await Promise.race([next, escalation]);
        const transportError = sandboxAcpTransportError(child);
        if (transportError) throw transportError;
      } catch (error) {
        escalated = error instanceof AcpPromptCancellationTimeoutError;
        void next.catch(() => undefined);
        throw await awaitSandboxAcpTransportError(child) ?? error;
      }
      if (item.done) {
        completed = true;
        if (deadlineError) throw deadlineError;
        break;
      }
      yield item.value;
    }
  } finally {
    settled = true;
    const consumerClosed = !completed && !escalated;
    if (!completed && !turnController.signal.aborted) {
      // A consumer that stops reading early still relinquishes the active ACP
      // turn; otherwise the next prompt would race an invisible old request.
      turnController.abort(new Error("ACP prompt consumer closed before completion"));
    }
    if (timeout !== undefined) clearTimeout(timeout);
    if (escalationTimer !== undefined) clearTimeout(escalationTimer);
    turnController.signal.removeEventListener("abort", escalate);
    options?.abortSignal?.removeEventListener("abort", forwardAbort);
    if (consumerClosed) {
      // AsyncGenerator.return() cannot interrupt the common engine while it
      // awaits a non-cooperative agent response. Even when return() resolves,
      // it does not prove the background ACP request stopped, so this session
      // is no longer safe to reuse: give cancel its grace, then fence child.
      void iterator.return?.().catch(() => undefined);
      await new Promise<void>((resolve) => setTimeout(resolve, cancelGraceMs));
      markDead();
      await child.kill("SIGKILL").catch(() => undefined);
    }
  }
}
