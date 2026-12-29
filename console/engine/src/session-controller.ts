import { Effect, Layer, SubscriptionRef } from "effect";
import { makeConsoleApiClient } from "./api-client.ts";
import { type LiveEventRecord, makeHttpSessionTransportLayer } from "./http-transport.ts";
import {
  type ManagedDeltaState,
  createManagedDeltaState,
  liveEventToManagedFrame,
  reduceManagedDeltaFrame,
} from "./managed-stream.ts";
import type { AuthPlugin } from "./plugins/auth.ts";
import { type BondPluginDescriptor, makeBondPluginRegistryLayer } from "./plugins/bond.ts";
import {
  type ConsoleEngineSnapshot,
  type SessionStreamEngineHandle,
  makeSessionStreamEngine,
} from "./session-engine.ts";
import { makeScriptedTransportLayer } from "./transport.ts";

export interface ConsoleSessionControllerState {
  readonly snapshot: ConsoleEngineSnapshot;
  readonly events: ReadonlyArray<LiveEventRecord>;
  readonly previewState: ManagedDeltaState;
  readonly cursor: string | undefined;
}

export interface ConsoleSessionController {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getState: () => ConsoleSessionControllerState;
  readonly getSnapshot: () => ConsoleEngineSnapshot;
  readonly getEvents: () => ReadonlyArray<LiveEventRecord>;
  readonly getPreviewState: () => ManagedDeltaState;
  readonly getCursor: () => string | undefined;
  readonly run: (
    action: (h: SessionStreamEngineHandle) => Effect.Effect<ConsoleEngineSnapshot, unknown>,
  ) => void;
  readonly submitText: (text: string) => void;
  readonly syncLiveEvents: () => void;
  readonly dispose: () => void;
}

export interface ConsoleSessionControllerConfig {
  readonly sessionId: string;
  readonly authLayer: Layer.Layer<AuthPlugin>;
  readonly bondDescriptors: ReadonlyArray<BondPluginDescriptor>;
  readonly apiBaseUrl?: string;
  readonly credentials?: RequestCredentials;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Headless Effect-TS session controller bridging `console_session_stream_v1_effect`
 * (`SessionStreamEngineHandle`), CMA HTTP+SSE transport, and ephemeral delta preview frames.
 * Strictly React-free and DOM-free so `console/web` remains a pure presentation shell.
 */
export function createConsoleSessionController(
  config: ConsoleSessionControllerConfig,
): ConsoleSessionController {
  let events: ReadonlyArray<LiveEventRecord> = [];
  let previewState: ManagedDeltaState = createManagedDeltaState();
  let pendingText = "Run verification check in sandbox";
  let lastCursor: string | undefined;
  let disposed = false;

  const seenEventIds = new Set<string>();
  const listeners = new Set<() => void>();
  const pendingSyncTimers = new Set<ReturnType<typeof setTimeout>>();

  const apiClient = config.apiBaseUrl
    ? makeConsoleApiClient({ baseUrl: config.apiBaseUrl, fetchImpl: config.fetchImpl })
    : null;

  const clearPendingTimers = () => {
    for (const timerId of pendingSyncTimers) {
      clearTimeout(timerId);
    }
    pendingSyncTimers.clear();
  };

  let currentSnapshot: ConsoleEngineSnapshot;
  let stateView: ConsoleSessionControllerState;

  const rebuildView = () => {
    stateView = {
      snapshot: currentSnapshot,
      events,
      previewState,
      cursor: lastCursor,
    };
  };

  const notify = () => {
    rebuildView();
    for (const l of listeners) l();
  };

  const mergeEvents = (incoming: ReadonlyArray<LiveEventRecord>) => {
    let added = false;
    let previewChanged = false;
    const next = [...events];
    for (const ev of incoming) {
      if (!seenEventIds.has(ev.event_id)) {
        seenEventIds.add(ev.event_id);
        next.push(ev);
        added = true;
      }
      const reduced = reduceManagedDeltaFrame(previewState, liveEventToManagedFrame(ev));
      if (reduced.state !== previewState) {
        previewState = reduced.state;
        previewChanged = true;
      }
    }
    if (added) {
      next.sort(
        (a, b) =>
          a.created_at_ms - b.created_at_ms ||
          a.thread_id.localeCompare(b.thread_id) ||
          a.thread_seq - b.thread_seq,
      );
      events = next;
    }
    if (added || previewChanged) {
      notify();
    }
  };

  const applyPreviewFrames = (frames: ReadonlyArray<Record<string, unknown>>) => {
    let changed = false;
    for (const frame of frames) {
      const reduced = reduceManagedDeltaFrame(previewState, frame);
      if (reduced.state !== previewState) {
        previewState = reduced.state;
        changed = true;
      }
    }
    if (changed) notify();
  };

  const transportLayer = config.apiBaseUrl
    ? makeHttpSessionTransportLayer({
        baseUrl: config.apiBaseUrl,
        sessionId: config.sessionId,
        credentials: config.credentials,
        fetchImpl: config.fetchImpl,
        nextMessagePayload: () => ({ text: pendingText }),
        onEventsReceived: mergeEvents,
        onPreviewFrames: applyPreviewFrames,
        onCursorChanged: (next) => {
          if (next !== lastCursor) {
            lastCursor = next;
            notify();
          }
        },
      })
    : makeScriptedTransportLayer();

  const layer = Layer.mergeAll(
    config.authLayer,
    transportLayer,
    makeBondPluginRegistryLayer(config.bondDescriptors),
  );
  const handle = Effect.runSync(
    makeSessionStreamEngine(config.sessionId).pipe(Effect.provide(layer)),
  );
  currentSnapshot = Effect.runSync(SubscriptionRef.get(handle.snapshotRef));
  rebuildView();

  const runAction = (
    action: (h: SessionStreamEngineHandle) => Effect.Effect<ConsoleEngineSnapshot, unknown>,
    afterOk?: () => void,
  ) => {
    if (disposed) return;
    void Effect.runPromise(action(handle).pipe(Effect.provide(layer))).then(
      (next) => {
        if (disposed) return;
        currentSnapshot = next;
        afterOk?.();
        notify();
      },
      () => {
        if (disposed) return;
        currentSnapshot = Effect.runSync(SubscriptionRef.get(handle.snapshotRef));
        notify();
      },
    );
  };

  const syncLiveEvents = () => {
    if (!apiClient || disposed) return;
    const drainIncremental = Effect.gen(function* () {
      let cursor = lastCursor;
      for (let i = 0; i < 16; i += 1) {
        const res = yield* apiClient.listSessionEventsPage(config.sessionId, {
          page: cursor,
          limit: 1000,
        });
        if (res.data.length > 0) {
          mergeEvents(res.data);
        }
        const nextCur = res.cursor ?? res.next_page;
        if (nextCur && nextCur !== lastCursor) {
          lastCursor = nextCur;
          notify();
        }
        if (!res.has_more || !res.next_page) {
          break;
        }
        cursor = res.next_page;
      }
    }).pipe(Effect.provide(config.authLayer));

    void Effect.runPromise(drainIncremental).catch(() => {});
  };

  const scheduleSyncLiveEvents = (delayMs: number) => {
    if (disposed) return;
    const timerId = setTimeout(() => {
      pendingSyncTimers.delete(timerId);
      if (disposed || listeners.size === 0) return;
      syncLiveEvents();
    }, delayMs);
    pendingSyncTimers.add(timerId);
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearPendingTimers();
        }
      };
    },
    getState: () => stateView,
    getSnapshot: () => currentSnapshot,
    getEvents: () => events,
    getPreviewState: () => previewState,
    getCursor: () => lastCursor,
    run: (action) => runAction(action),
    syncLiveEvents,
    submitText: (text) => {
      const cleaned = text.trim();
      if (!cleaned) return;
      pendingText = cleaned;
      runAction(
        (h) => h.submitMessage,
        () => {
          if (!config.apiBaseUrl) {
            const seq = events.length + 1;
            mergeEvents([
              {
                workspace_id: "default",
                session_id: config.sessionId,
                thread_id: "main",
                thread_seq: seq,
                event_id: `sevt_local_${seq}`,
                event_type: "user.message",
                payload: { text: cleaned },
                created_at_ms: Date.now(),
              },
            ]);
          } else {
            scheduleSyncLiveEvents(400);
            scheduleSyncLiveEvents(1100);
          }
        },
      );
    },
    dispose: () => {
      disposed = true;
      clearPendingTimers();
      listeners.clear();
    },
  };
}
