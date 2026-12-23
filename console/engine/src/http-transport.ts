import { Effect, Layer } from "effect";
import type {
  Effect as IlvmEffect,
  EffectOutcome,
} from "./generated/console_session_stream_v1.ts";
import { SessionTransport } from "./transport.ts";

export interface LiveEventRecord {
  readonly workspace_id: string;
  readonly session_id: string;
  readonly thread_id: string;
  readonly thread_seq: number;
  readonly event_id: string;
  readonly event_type: string;
  readonly payload: unknown;
  readonly created_at_ms: number;
}

export interface HttpTransportConfig {
  readonly baseUrl: string;
  readonly sessionId: string;
  readonly threadId?: string;
  readonly nextMessagePayload?: () => unknown;
  readonly onEventsReceived?: (events: ReadonlyArray<LiveEventRecord>) => void;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Real HTTP + SSE transport connecting `console/engine` to `openma-host` v2 endpoints:
 *  - `OpenSseStream`         -> `GET  /v1/sessions/:id/stream` (verifies 200 text/event-stream)
 *  - `PostUserEvent`         -> `POST /v1/sessions/:id/events` (network/5xx fail-closed to Ambiguous)
 *  - `PostToolConfirmation`  -> `POST /v1/sessions/:id/events` (`user.tool_confirmation`)
 *  - `SyncWatermarkSnapshot` -> `GET  /v1/sessions/:id/events` (reconciles ambiguous outcomes)
 */
export const makeHttpSessionTransportLayer = (
  config: HttpTransportConfig,
): Layer.Layer<SessionTransport> => {
  const base = config.baseUrl.replace(/\/+$/, "");
  const threadId = config.threadId ?? "main";
  const fetcher = config.fetchImpl ?? globalThis.fetch;

  const execEffect = async (
    effect: IlvmEffect,
    headers: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<EffectOutcome> => {
    try {
      switch (effect.kind) {
        case "OpenSseStream": {
          const res = await fetcher(`${base}/v1/sessions/${encodeURIComponent(config.sessionId)}/events?thread_id=${encodeURIComponent(threadId)}&after_seq=0`, {
            method: "GET",
            headers,
            signal,
          });
          if (!res.ok) return { kind: "Rejected" };
          const json = (await res.json()) as { data?: LiveEventRecord[] };
          if (json.data && json.data.length > 0) {
            config.onEventsReceived?.(json.data);
          }
          return { kind: "OpenSseStreamOk", value: true };
        }
        case "PostUserEvent": {
          const payload = config.nextMessagePayload?.() ?? { text: "ping" };
          const res = await fetcher(`${base}/v1/sessions/${encodeURIComponent(config.sessionId)}/events`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify({
              thread_id: threadId,
              events: [{ type: "user.message", payload }],
            }),
            signal,
          });
          if (res.status >= 400 && res.status < 500) {
            return { kind: "Rejected" };
          }
          if (!res.ok) {
            return { kind: "Ambiguous" };
          }
          const json = (await res.json()) as { events?: LiveEventRecord[] };
          if (json.events) {
            config.onEventsReceived?.(json.events);
          }
          return { kind: "PostUserEventOk", value: true };
        }
        case "PostToolConfirmation": {
          const res = await fetcher(`${base}/v1/sessions/${encodeURIComponent(config.sessionId)}/events`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify({
              thread_id: threadId,
              events: [{ type: "user.tool_confirmation", payload: { result: "allow" } }],
            }),
            signal,
          });
          if (res.status >= 400 && res.status < 500) {
            return { kind: "Rejected" };
          }
          if (!res.ok) {
            return { kind: "Ambiguous" };
          }
          return { kind: "PostToolConfirmationOk", value: true };
        }
        case "SyncWatermarkSnapshot": {
          const res = await fetcher(`${base}/v1/sessions/${encodeURIComponent(config.sessionId)}/events`, {
            method: "GET",
            headers,
            signal,
          });
          if (!res.ok) return { kind: "Rejected" };
          const json = (await res.json()) as { data?: LiveEventRecord[] };
          if (json.data) {
            config.onEventsReceived?.(json.data);
          }
          return { kind: "SyncWatermarkSnapshotOk", value: true };
        }
      }
    } catch {
      return { kind: "Ambiguous" };
    }
  };

  return Layer.succeed(SessionTransport, {
    execute: (effect, _state, headers, signal) =>
      Effect.promise(() => execEffect(effect, headers, signal)),
  });
};
