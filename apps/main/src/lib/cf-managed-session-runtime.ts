import type {
  ArchivedSessionThread,
  SessionThreadEventStreamPort,
  SessionThreadLifecycleCommandPort,
  StreamSessionEvent,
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
import type {
  SessionEventStreamPort,
  SubscribeSessionEvents,
} from "@open-managed-agents/session-runtime-contract/stream";
import {
  encodeRuntimeSessionEvent,
  encodeRuntimeSessionStart,
  RuntimeEventStreamDecoder,
} from "@open-managed-agents/managed-agents-adapters-runtime";
import {
  createSessionExecutionWakeupMessage,
  type Queue,
  type SessionExecutionWakeupMessage,
  type SessionExecutionWakeupReason,
} from "@open-managed-agents/queue";
import {
  EMPTY_CF_SANDBOX_IMAGE_CATALOG,
  resolveCfSandboxImage,
  type CfSandboxImageCatalog,
} from "./cf-sandbox-images";

export interface CfManagedSessionRuntimeAdapterOptions {
  /** Optional queue fallback when direct SessionDO notification fails (#589). */
  wakeupQueue?: Queue<SessionExecutionWakeupMessage>;
  onWakeupPublishError?: (error: unknown, message: SessionExecutionWakeupMessage) => void;
}

interface RuntimeFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface RuntimeWebSocket {
  accept(): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "message" | "close" | "error",
    listener: (event: { data?: unknown }) => void,
  ): void;
}

function socketMessages(socket: RuntimeWebSocket): AsyncIterable<string> {
  return (async function* () {
    const values: string[] = [];
    let pending: ((value: IteratorResult<string>) => void) | null = null;
    let finished = false;
    const finish = () => {
      finished = true;
      const resolve = pending;
      pending = null;
      resolve?.({ done: true, value: undefined });
    };
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || finished) return;
      const resolve = pending;
      pending = null;
      if (resolve !== null) resolve({ done: false, value: event.data });
      else values.push(event.data);
    });
    socket.addEventListener("close", finish);
    socket.addEventListener("error", finish);
    socket.accept();
    try {
      while (values.length > 0 || !finished) {
        const value = values.shift();
        if (value !== undefined) {
          yield value;
          continue;
        }
        const item = await new Promise<IteratorResult<string>>((resolve) => {
          pending = resolve;
        });
        if (item.done) break;
        yield item.value;
      }
    } finally {
      try {
        socket.close(1000, "subscription closed");
      } catch {
        // Peer-close and error events can transition Cloudflare's socket to
        // CLOSED before the iterator unwinds. Closing an already-closed
        // socket throws and must not bypass the adapter's replay/reconnect
        // loop.
      }
    }
  })();
}

export class CfManagedSessionRuntimeAdapter
  implements
    SessionLifecycleCommandPort,
    SessionEventDispatchPort,
    SessionThreadLifecycleCommandPort,
    SessionEventStreamPort,
    SessionThreadEventStreamPort
{
  constructor(
    private readonly fetcher: RuntimeFetcher,
    /** Operator SANDBOX_IMAGES catalog; empty when unset. Read lazily so a
     * malformed catalog fails only the session starts that need it. */
    private readonly sandboxImages: () => CfSandboxImageCatalog = () => EMPTY_CF_SANDBOX_IMAGE_CATALOG,
    private readonly options: CfManagedSessionRuntimeAdapterOptions = {},
  ) {}

  async sessionStarted(input: StartSessionExecution): Promise<void> {
    // The Environment's `_oma.sandbox_image` alias is resolved here, at
    // session start, so an alias the operator has since removed fails the
    // start instead of silently running on the default container.
    const alias = input.environment.openma?.sandboxImage;
    const sandboxImage = alias === undefined ? undefined : resolveCfSandboxImage(
      this.sandboxImages(),
      alias,
      input.environment.id,
    );
    try {
      await this.send({
        workspaceId: input.workspaceId,
        path: `/sessions/${encodeURIComponent(input.sessionId)}/init`,
        init: {
          method: "PUT",
          body: JSON.stringify({
            ...encodeRuntimeSessionStart(input),
            ...(sandboxImage !== undefined && { sandbox_image: sandboxImage }),
          }),
        },
      });
    } catch (error) {
      if (this.options.wakeupQueue !== undefined && input.initialEvents.length > 0) {
        const message = createSessionExecutionWakeupMessage({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          reason: "bootstrap",
        });
        try {
          await this.options.wakeupQueue.enqueue(message);
          return;
        } catch (enqueueError) {
          this.options.onWakeupPublishError?.(enqueueError, message);
        }
      }
      throw error;
    }
  }

  async sessionStopped(input: StopSessionExecution): Promise<void> {
    await this.send({
      workspaceId: input.workspaceId,
      path: `/sessions/${encodeURIComponent(input.sessionId)}/destroy`,
      init: { method: "DELETE" },
    });
  }

  async sessionEventsAccepted(input: AcceptedSessionEvents): Promise<void> {
    for (const event of input.events) {
      try {
        await this.send({
          workspaceId: input.workspaceId,
          path: `/sessions/${encodeURIComponent(input.sessionId)}/event`,
          init: {
            method: "POST",
            body: JSON.stringify(encodeRuntimeSessionEvent(event)),
          },
        });
      } catch (error) {
        if (this.options.wakeupQueue !== undefined && event.type !== "system.message") {
          const reason: SessionExecutionWakeupReason =
            event.type === "user.custom_tool_result"
              ? "custom_tool_result"
              : event.type === "user.tool_confirmation"
                ? "tool_confirmation"
                : event.type === "user.interrupt"
                  ? "interrupt"
                  : "event_admitted";
          const laneId =
            "sessionThreadId" in event && typeof event.sessionThreadId === "string"
              ? event.sessionThreadId
              : undefined;
          const message = createSessionExecutionWakeupMessage({
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            executionId: event.id,
            ...(laneId !== undefined ? { laneId } : {}),
            reason,
          });
          try {
            await this.options.wakeupQueue.enqueue(message);
            continue;
          } catch (enqueueError) {
            this.options.onWakeupPublishError?.(enqueueError, message);
          }
        }
        throw error;
      }
    }
  }

  async sessionThreadArchived(input: ArchivedSessionThread): Promise<void> {
    await this.send({
      workspaceId: input.workspaceId,
      path: `/sessions/${encodeURIComponent(input.sessionId)}/threads/${encodeURIComponent(input.threadId)}/archive`,
      init: { method: "POST", body: "{}" },
    });
  }

  subscribe(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
  ): AsyncIterable<StreamSessionEvent> {
    return this.stream(input);
  }

  private async *stream(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
  ): AsyncIterable<StreamSessionEvent> {
    const deltaTypes = new Set(input.deltaEventTypes ?? []);
    const decoder = new RuntimeEventStreamDecoder(deltaTypes);
    // Same-id re-emit is allowed when `processed_at` changes (queued →
    // stamped). Track the last seen processing stamp per id.
    const seenCanonicalProcessedAt = new Map<string, string | null>();
    let replay = false;
    for (;;) {
      let response: Response;
      try {
        response = await this.fetcher.fetch(
          `https://managed-runtime/sessions/${encodeURIComponent(input.sessionId)}/ws`,
          {
            method: "GET",
            headers: {
              Connection: "Upgrade",
              Upgrade: "websocket",
              "x-oma-workspace-id": input.workspaceId,
              // OMA queue-lifecycle extension frames (live only).
              "x-oma-include": "queue_lifecycle",
              ...(replay && { "x-oma-replay": "1" }),
            },
          },
        );
      } catch (error) {
        if (!replay) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      const socket = (response as Response & {
        webSocket?: RuntimeWebSocket | null;
      })
        .webSocket;
      if (socket == null) {
        if (replay) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        throw new Error("Managed session runtime did not accept the event stream");
      }
      for await (const frame of socketMessages(socket)) {
        let raw: unknown;
        try {
          raw = JSON.parse(frame);
        } catch {
          continue;
        }
        if (
          "threadId" in input &&
          (raw === null ||
            typeof raw !== "object" ||
            (raw as { session_thread_id?: unknown }).session_thread_id !==
              input.threadId)
        ) continue;
        const rawEvent = raw as { id?: unknown; type?: unknown; processed_at?: unknown };
        const canonicalEventId =
          typeof rawEvent.id === "string" ? rawEvent.id : undefined;
        const processedAt =
          rawEvent.processed_at === null || typeof rawEvent.processed_at === "string"
            ? (rawEvent.processed_at as string | null)
            : undefined;
        if (canonicalEventId !== undefined && processedAt !== undefined) {
          const previous = seenCanonicalProcessedAt.get(canonicalEventId);
          if (previous !== undefined && previous === processedAt) continue;
          seenCanonicalProcessedAt.set(canonicalEventId, processedAt);
        } else if (canonicalEventId !== undefined) {
          if (seenCanonicalProcessedAt.has(canonicalEventId)) continue;
          seenCanonicalProcessedAt.set(canonicalEventId, null);
        }
        for (const event of decoder.decode(raw)) yield event;
        // Idle is not a stream-end signal: clients may keep listening for
        // the next turn. Only terminated/deleted close this subscription.
        if (
          rawEvent.type === "session.status_terminated" ||
          rawEvent.type === "session.deleted" ||
          ("threadId" in input &&
            rawEvent.type === "session.thread_status_terminated")
        ) return;
      }
      replay = true;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  private async send(input: {
    workspaceId: string;
    path: string;
    init: RequestInit;
  }): Promise<void> {
    const response = await this.fetcher.fetch(`https://managed-runtime${input.path}`, {
      ...input.init,
      headers: {
        "content-type": "application/json",
        "x-oma-workspace-id": input.workspaceId,
        ...input.init.headers,
      },
    });
    if (!response.ok) {
      throw new Error(
        `Managed session runtime request failed: ${input.init.method ?? "GET"} ${input.path} (${response.status})`,
      );
    }
  }
}
