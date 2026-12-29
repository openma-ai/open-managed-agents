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
  readonly initialPageCursor?: string;
  readonly nextMessagePayload?: () => unknown;
  readonly onEventsReceived?: (events: ReadonlyArray<LiveEventRecord>) => void;
  readonly onPreviewFrames?: (frames: ReadonlyArray<Record<string, unknown>>) => void;
  readonly onCursorChanged?: (cursor: string) => void;
  readonly credentials?: RequestCredentials;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Pure SSE frame block parser extracting both canonical JSON `LiveEventRecord` payloads and
 * ephemeral CMA preview frames (`event_start` / `event_delta`) from standard `text/event-stream`
 * (`id:` / `event:` / `data:` separated by blank lines).
 */
export function parseSseBlocks(buffer: string): {
  readonly events: LiveEventRecord[];
  readonly previewFrames: Record<string, unknown>[];
  readonly rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const parts = normalized.split("\n\n");
  const rest = parts.pop() ?? "";
  const events: LiveEventRecord[] = [];
  const previewFrames: Record<string, unknown>[] = [];

  for (const block of parts) {
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const raw = dataLines.join("\n").trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed.event_id === "string" &&
        typeof parsed.event_type === "string"
      ) {
        events.push(parsed as unknown as LiveEventRecord);
      } else if (
        parsed &&
        (parsed.type === "event_start" || parsed.type === "event_delta")
      ) {
        previewFrames.push(parsed);
      }
    } catch {
      // Ignore non-JSON keepalive / comment frames
    }
  }
  return { events, previewFrames, rest };
}

/**
 * Real CMA HTTP + SSE transport connecting `console/engine` to OpenMA v2 hosts
 * (local `openma-host`, Cloudflare Workers, and Vercel Serverless — zero WebSocket):
 *  - `OpenSseStream`         -> `GET  /v1/sessions/:id/events/stream` (drains backlog + live tail)
 *  - `PostUserEvent`         -> `POST /v1/sessions/:id/events` (network/5xx fail-closed to Ambiguous)
 *  - `PostToolConfirmation`  -> `POST /v1/sessions/:id/events` (`user.tool_confirmation`)
 *  - `SyncEventsPage`        -> `GET  /v1/sessions/:id/events?page=...` (walks CMA `next_page`)
 */
export const makeHttpSessionTransportLayer = (
  config: HttpTransportConfig,
): Layer.Layer<SessionTransport> => {
  const base = config.baseUrl.replace(/\/+$/, "");
  const threadId = config.threadId ?? "main";
  const fetcher = config.fetchImpl ?? globalThis.fetch;

  let latestCursor: string | undefined = config.initialPageCursor;
  let activeSseAbort: AbortController | null = null;

  const updateCursor = (next?: string) => {
    if (next && next !== latestCursor) {
      latestCursor = next;
      config.onCursorChanged?.(next);
    }
  };

  const pumpSseBody = async (body: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { events, previewFrames, rest } = parseSseBlocks(buffer);
        buffer = rest;
        if (events.length > 0) {
          config.onEventsReceived?.(events);
        }
        if (previewFrames.length > 0) {
          config.onPreviewFrames?.(previewFrames);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        const { events, previewFrames } = parseSseBlocks(`${buffer}\n\n`);
        if (events.length > 0) {
          config.onEventsReceived?.(events);
        }
        if (previewFrames.length > 0) {
          config.onPreviewFrames?.(previewFrames);
        }
      }
    } catch {
      // Aborted or server closed stream cleanly
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  };

  const drainCmaPages = async (
    headers: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    let cursor = latestCursor;
    for (let pageIdx = 0; pageIdx < 32; pageIdx += 1) {
      const qs = new URLSearchParams();
      if (cursor) qs.set("page", cursor);
      qs.set("limit", "1000");
      const res = await fetcher(
        `${base}/v1/sessions/${encodeURIComponent(config.sessionId)}/events?${qs.toString()}`,
        {
          method: "GET",
          ...(config.credentials ? { credentials: config.credentials } : {}),
          headers,
          signal,
        },
      );
      if (!res.ok) return false;
      const json = (await res.json()) as {
        data?: LiveEventRecord[];
        has_more?: boolean;
        next_page?: string;
        cursor?: string;
      };
      if (json.data && json.data.length > 0) {
        config.onEventsReceived?.(json.data);
      }
      updateCursor(json.cursor ?? json.next_page);
      if (!json.has_more || !json.next_page) {
        break;
      }
      cursor = json.next_page;
    }
    return true;
  };

  const execEffect = async (
    effect: IlvmEffect,
    headers: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<EffectOutcome> => {
    try {
      switch (effect.kind) {
        case "OpenSseStream": {
          if (activeSseAbort) {
            activeSseAbort.abort();
            activeSseAbort = null;
          }
          const streamAbort = new AbortController();
          activeSseAbort = streamAbort;
          if (signal) {
            if (signal.aborted) {
              streamAbort.abort();
              return { kind: "Rejected" };
            }
            signal.addEventListener("abort", () => streamAbort.abort(), { once: true });
          }

          const qs = new URLSearchParams();
          if (latestCursor) qs.set("page", latestCursor);
          qs.append("event_deltas[]", "agent.message");
          qs.append("event_deltas[]", "agent.thinking");
          const suffix = qs.toString() ? `?${qs.toString()}` : "";
          const res = await fetcher(
            `${base}/v1/sessions/${encodeURIComponent(config.sessionId)}/events/stream${suffix}`,
            {
              method: "GET",
              ...(config.credentials ? { credentials: config.credentials } : {}),
              headers: { accept: "text/event-stream", ...headers },
              signal: streamAbort.signal,
            },
          );
          if (streamAbort.signal.aborted || activeSseAbort !== streamAbort) {
            return { kind: "Rejected" };
          }
          if (!res.ok) return { kind: "Rejected" };

          const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
          if (contentType.includes("text/event-stream") && res.body) {
            const pump = pumpSseBody(res.body);
            // Allow drain-and-close Serverless SSE (Vercel/CF) to flush immediately while
            // never blocking long-lived `openma-host` SSE streams from entering Live state.
            let flushTimer: ReturnType<typeof setTimeout> | null = null;
            try {
              await Promise.race([
                pump,
                new Promise<void>((resolve) => {
                  flushTimer = setTimeout(resolve, 25);
                }),
              ]);
            } finally {
              if (flushTimer !== null) {
                clearTimeout(flushTimer);
              }
            }
          } else {
            const json = (await res.json()) as {
              data?: LiveEventRecord[];
              cursor?: string;
              next_page?: string;
            };
            if (streamAbort.signal.aborted || activeSseAbort !== streamAbort) {
              return { kind: "Rejected" };
            }
            if (json.data && json.data.length > 0) {
              config.onEventsReceived?.(json.data);
            }
            updateCursor(json.cursor ?? json.next_page);
          }
          if (streamAbort.signal.aborted || activeSseAbort !== streamAbort) {
            return { kind: "Rejected" };
          }
          return { kind: "OpenSseStreamOk", value: true };
        }
        case "PostUserEvent": {
          const payload = config.nextMessagePayload?.() ?? { text: "ping" };
          const res = await fetcher(
            `${base}/v1/sessions/${encodeURIComponent(config.sessionId)}/events`,
            {
              method: "POST",
              ...(config.credentials ? { credentials: config.credentials } : {}),
              headers: { "content-type": "application/json", ...headers },
              body: JSON.stringify({
                thread_id: threadId,
                events: [{ type: "user.message", payload }],
              }),
              signal,
            },
          );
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
          const res = await fetcher(
            `${base}/v1/sessions/${encodeURIComponent(config.sessionId)}/events`,
            {
              method: "POST",
              ...(config.credentials ? { credentials: config.credentials } : {}),
              headers: { "content-type": "application/json", ...headers },
              body: JSON.stringify({
                thread_id: threadId,
                events: [{ type: "user.tool_confirmation", payload: { result: "allow" } }],
              }),
              signal,
            },
          );
          if (res.status >= 400 && res.status < 500) {
            return { kind: "Rejected" };
          }
          if (!res.ok) {
            return { kind: "Ambiguous" };
          }
          return { kind: "PostToolConfirmationOk", value: true };
        }
        case "SyncEventsPage": {
          const ok = await drainCmaPages(headers, signal);
          if (!ok) return { kind: "Rejected" };
          return { kind: "SyncEventsPageOk", value: true };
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
