import { sessionExecutionEvents } from "@open-managed-agents/session-runtime-contract/coordination";
import { sessionExecutionPlacement } from "@open-managed-agents/domain/environment-work";
import type {
  Session,
  Environment,
  EnvironmentSessionWorkEnqueuerPort,
  EnvironmentWorkEnvironmentSourcePort,
  SessionEventStreamPort,
  SessionThreadEventStreamPort,
  StreamSessionEvent,
  SubscribeSessionEvents,
  SubscribeSessionThreadEvents,
} from "@open-managed-agents/managed-agents-application";
import type {
  AcceptedSessionEvents,
  SessionEventDispatchPort,
} from "@open-managed-agents/session-runtime-contract/dispatch";
import type {
  SessionLifecycleCommandPort,
  StartSessionExecution,
  StopSessionExecution,
} from "@open-managed-agents/session-runtime-contract/lifecycle";

export interface EnvironmentAwareSessionLifecycleRouterDependencies {
  environments: EnvironmentWorkEnvironmentSourcePort;
  runtime: SessionLifecycleCommandPort;
  selfHostedWork: EnvironmentSessionWorkEnqueuerPort;
  /**
   * Remove session-scoped files and output artifacts after a managed session
   * is deleted. This is deliberately an adapter hook: providers own the
   * storage implementation (R2, S3, or local FS), while the router owns the
   * ordering relative to runtime shutdown.
   */
  cleanupSession?: (input: {
    workspaceId: string;
    sessionId: string;
    reason: "deleted";
  }) => Promise<void>;
}

export type EnvironmentExecutionAuthority =
  | "session_execution"
  | "environment_work";

/**
 * Select the sole scheduling authority for a Session. Self-hosted placement
 * gives the Environment Worker one claim over the combined sandbox+harness
 * executor; managed placement keeps the harness on Session execution.
 */
export function environmentExecutionAuthority(
  environment: Pick<Environment, "config">,
  session?: Pick<Session, "agent">,
): EnvironmentExecutionAuthority {
  return sessionExecutionPlacement(environment, session).authority;
}

export class EnvironmentAwareSessionLifecycleRouter
  implements SessionLifecycleCommandPort
{
  constructor(
    private readonly dependencies: EnvironmentAwareSessionLifecycleRouterDependencies,
  ) {}

  async sessionStarted(input: StartSessionExecution): Promise<void> {
    if (environmentExecutionAuthority(input.environment, input.session) === "session_execution") {
      await this.dependencies.runtime.sessionStarted(input);
      return;
    }
    const result = await this.dependencies.selfHostedWork.enqueue({
      workspaceId: input.workspaceId,
      environment: input.environment,
      session: input.session,
    });
    if (result.type === "rejected") throw new Error(result.message);
  }

  async sessionStopped(input: StopSessionExecution): Promise<void> {
    const environment = await this.dependencies.environments.find({
      workspaceId: input.workspaceId,
      environmentId: input.session.environmentId,
    });
    if (environment === null) {
      // The Environment can be gone before its Sessions stop: operators delete
      // Environments that still have live Sessions, and deleteSession runs this
      // hook after the Session row is already removed. For a deletion there is
      // nothing left to stop through the Environment's placement, so fall
      // through to best-effort cleanup instead of failing the DELETE. Other
      // stop reasons keep the strict lookup: a live stop should surface the
      // missing Environment rather than silently skip routing.
      if (input.reason !== "deleted") {
        throw new Error(
          `Environment ${input.session.environmentId} was not found while stopping Session ${input.sessionId}`,
        );
      }
    } else if (environmentExecutionAuthority(environment, input.session) === "session_execution") {
      await this.dependencies.runtime.sessionStopped(input);
    } else {
      const result = await this.dependencies.selfHostedWork.stop({
        workspaceId: input.workspaceId,
        session: input.session,
        reason: input.reason,
      });
      if (result.type === "conflict") throw new Error(result.message);
    }

    // The session row is already gone by the time this hook runs. Cleanup is
    // therefore best-effort and must not turn a successful DELETE into a 500;
    // operators can reconcile any provider-side orphan from its manifest.
    if (input.reason === "deleted" && this.dependencies.cleanupSession) {
      try {
        await this.dependencies.cleanupSession({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          reason: input.reason,
        });
      } catch (error) {
        console.warn("[session-lifecycle] deletion cleanup failed", {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          error,
        });
      }
    }
  }
}

export interface EnvironmentAwareSessionEventDispatchRouterDependencies {
  runtime: SessionEventDispatchPort;
  selfHostedWork: Pick<EnvironmentSessionWorkEnqueuerPort, "stop" | "interruptTarget">
    & Partial<Pick<EnvironmentSessionWorkEnqueuerPort, "enqueue">>;
}

/**
 * Routes accepted inputs to exactly one brain. The application has already
 * committed these events to the canonical log before this hook runs. A
 * self-hosted Environment Work keeps its sandbox-side control channel open
 * and consumes that log, so dispatching here as well would execute the same
 * turn a second time outside the sandbox. Interrupt is a control-plane stop
 * request, not a second execution: revoke the existing Work through its CAS.
 */
export class EnvironmentAwareSessionEventDispatchRouter
  implements SessionEventDispatchPort
{
  constructor(
    private readonly dependencies: EnvironmentAwareSessionEventDispatchRouterDependencies,
  ) {}

  static forWorkspace(runtime: SessionEventDispatchPort, workFor: (workspaceId: string) => EnvironmentAwareSessionEventDispatchRouterDependencies["selfHostedWork"]): EnvironmentAwareSessionEventDispatchRouter {
    return new EnvironmentAwareSessionEventDispatchRouter({runtime,selfHostedWork:{
      enqueue: input => {
        const work = workFor(input.workspaceId);
        if (!work.enqueue) throw new Error("Atomic Session Work enqueue is not configured");
        return work.enqueue(input);
      },
      stop: input => workFor(input.workspaceId).stop(input),
      interruptTarget: input => {
        const work=workFor(input.workspaceId);
        if (!work.interruptTarget) throw new Error("Environment Work interrupt target binding is not configured");
        return work.interruptTarget(input);
      },
    }});
  }

  async sessionEventsAccepted(input: AcceptedSessionEvents): Promise<void> {
    if (environmentExecutionAuthority(input.environment, input.session) === "session_execution") {
      await this.dependencies.runtime.sessionEventsAccepted(input);
      return;
    }
    await this.stopAcceptedInterrupts(input);
    // Ensure a Session-level consumer, never dispatch these inputs to a second
    // brain. Pure interrupts and deferred/cancelled inputs cannot start Work.
    if (sessionExecutionEvents(input.events.filter(event => event.cancelled_at_ms == null
      && !("deferredUntilToolResults" in event && event.deferredUntilToolResults?.length))).length > 0) {
      if (!this.dependencies.selfHostedWork.enqueue) throw new Error("Atomic Session Work enqueue is not configured");
      const result = await this.dependencies.selfHostedWork.enqueue({
        workspaceId: input.workspaceId, environment: input.environment, session: input.session,
      });
      if (result.type === "rejected") throw new Error(result.message);
    }
  }

  async recoverSessionScheduling(input: AcceptedSessionEvents & { expectedSessionRevision: number }): Promise<void> {
    if (environmentExecutionAuthority(input.environment, input.session) !== "environment_work") return;
    if (sessionExecutionEvents(input.events).length === 0) return;
    if (!this.dependencies.selfHostedWork.enqueue) throw new Error("Atomic Session Work enqueue is not configured");
    const result = await this.dependencies.selfHostedWork.enqueue({
      workspaceId: input.workspaceId, environment: input.environment, session: input.session,
      expectedSessionRevision: input.expectedSessionRevision,
      recoveryEventIds: input.events.map(event => event.id),
    });
    if (result.type === "rejected") throw new Error(result.message);
  }

  async bindInterruptTarget(input: Omit<AcceptedSessionEvents, "events">): Promise<string | null> {
    if (environmentExecutionAuthority(input.environment, input.session) !== "environment_work") return null;
    if (!this.dependencies.selfHostedWork.interruptTarget) throw new Error("Environment Work interrupt target binding is not configured");
    return this.dependencies.selfHostedWork.interruptTarget(input);
  }

  async reconcileAcceptedInterrupts(input: AcceptedSessionEvents): Promise<void> {
    if (environmentExecutionAuthority(input.environment, input.session) === "environment_work") await this.stopAcceptedInterrupts(input);
  }

  private async stopAcceptedInterrupts(input: AcceptedSessionEvents): Promise<void> {
    // Missing legacy metadata is not the explicit null (no Work) intent.
    // Without a durable target identity, neither time nor the latest Work can
    // safely reconstruct cancellation; preserve the input and fail visibly.
    if (input.events.some(event => event.type === "user.interrupt" && event.environmentWorkId === undefined)) {
      throw new Error("Cannot safely recover interrupt: missing its accepted Environment Work target");
    }
    const targets = new Set(input.events.flatMap(event => event.type === "user.interrupt" && event.environmentWorkId != null ? [event.environmentWorkId] : []));
    for (const workId of targets) {
      const result = await this.dependencies.selfHostedWork.stop({
        workspaceId: input.workspaceId,
        session: input.session,
        reason: "interrupted",
        workId,
      });
      if (result.type === "conflict") throw new Error(result.message);
    }
  }
}

type CompleteSessionEventStream =
  & SessionEventStreamPort
  & SessionThreadEventStreamPort;

export interface EnvironmentAwareSessionEventStreamRouterDependencies {
  environments: EnvironmentWorkEnvironmentSourcePort;
  runtime: CompleteSessionEventStream;
  selfHosted: CompleteSessionEventStream;
}

/**
 * Selects the live event source using the same single-authority rule as
 * lifecycle and dispatch. A self-hosted worker persists its output directly
 * into the canonical log, whereas a managed runtime may expose transient
 * start/delta frames through its own stream.
 */
export class EnvironmentAwareSessionEventStreamRouter
  implements SessionEventStreamPort, SessionThreadEventStreamPort
{
  constructor(
    private readonly dependencies: EnvironmentAwareSessionEventStreamRouterDependencies,
  ) {}

  subscribe(input: SubscribeSessionEvents): AsyncIterable<StreamSessionEvent>;
  subscribe(input: SubscribeSessionThreadEvents): AsyncIterable<StreamSessionEvent>;
  subscribe(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
  ): AsyncIterable<StreamSessionEvent> {
    // Hand-written rather than an async generator: a generator waiting on
    // its inner stream queues return() until the next event, so a reader
    // that disconnects from an idle Session would stay subscribed.
    let inner: Promise<AsyncIterator<StreamSessionEvent>> | undefined;
    let closed = false;
    const open = () => inner ??= this.route(input);
    const done = (): IteratorResult<StreamSessionEvent> => ({ value: undefined, done: true });
    return {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          if (closed) return done();
          const iterator = await open();
          return closed ? done() : iterator.next();
        },
        return: async () => {
          closed = true;
          if (inner !== undefined) {
            const iterator = await inner.catch(() => undefined);
            await iterator?.return?.();
          }
          return done();
        },
      }),
    };
  }

  private async route(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
  ): Promise<AsyncIterator<StreamSessionEvent>> {
    const environment = await this.dependencies.environments.find({
      workspaceId: input.workspaceId,
      environmentId: input.session.environmentId,
    });
    if (environment === null) {
      throw new Error(
        `Environment ${input.session.environmentId} was not found while streaming Session ${input.sessionId}`,
      );
    }
    const stream = environmentExecutionAuthority(environment, input.session) === "session_execution"
      ? this.dependencies.runtime
      : this.dependencies.selfHosted;
    return "threadId" in input
      ? stream.subscribe(input)[Symbol.asyncIterator]()
      : stream.subscribe(input)[Symbol.asyncIterator]();
  }
}
