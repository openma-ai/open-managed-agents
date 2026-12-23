import {
  type ConsoleEngineSnapshot,
  type LiveEventRecord,
  type SessionStreamEngineHandle,
  makeBondPluginRegistryLayer,
  makeHttpSessionTransportLayer,
  makeScriptedTransportLayer,
  makeSessionStreamEngine,
} from "@openma/console-engine";
import { Effect, Layer, SubscriptionRef } from "effect";
import { useMemo, useState, useSyncExternalStore } from "react";
import type { AuthPluginUi, BondPluginUi } from "./plugins/types.ts";

interface AppProps {
  readonly authPlugin: AuthPluginUi;
  readonly bondPlugins: ReadonlyArray<BondPluginUi>;
  readonly apiBaseUrl?: string;
}

interface EngineBridge {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => ConsoleEngineSnapshot;
  readonly getEvents: () => ReadonlyArray<LiveEventRecord>;
  readonly run: (action: (h: SessionStreamEngineHandle) => Effect.Effect<ConsoleEngineSnapshot, unknown>) => void;
}

function createEngineBridge(
  sessionId: string,
  authPlugin: AuthPluginUi,
  bondPlugins: ReadonlyArray<BondPluginUi>,
  apiBaseUrl?: string,
): EngineBridge {
  let events: ReadonlyArray<LiveEventRecord> = [];
  const seenEventIds = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of listeners) l();
  };

  const transportLayer = apiBaseUrl
    ? makeHttpSessionTransportLayer({
        baseUrl: apiBaseUrl,
        sessionId,
        onEventsReceived: (incoming) => {
          let added = false;
          const next = [...events];
          for (const ev of incoming) {
            if (!seenEventIds.has(ev.event_id)) {
              seenEventIds.add(ev.event_id);
              next.push(ev);
              added = true;
            }
          }
          if (added) {
            events = next;
            notify();
          }
        },
      })
    : makeScriptedTransportLayer();

  const layer = Layer.mergeAll(
    authPlugin.layer,
    transportLayer,
    makeBondPluginRegistryLayer(bondPlugins.map((p) => p.descriptor)),
  );
  const handle = Effect.runSync(makeSessionStreamEngine(sessionId).pipe(Effect.provide(layer)));
  let current = Effect.runSync(SubscriptionRef.get(handle.snapshotRef));

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => current,
    getEvents: () => events,
    run: (action) => {
      void Effect.runPromise(action(handle).pipe(Effect.provide(layer))).then(
        (next) => {
          current = next;
          notify();
        },
        () => {
          current = Effect.runSync(SubscriptionRef.get(handle.snapshotRef));
          notify();
        },
      );
    },
  };
}

export function App({ authPlugin, bondPlugins, apiBaseUrl }: AppProps) {
  const [activeRoute, setActiveRoute] = useState<string>("/sessions");
  const bridge = useMemo(
    () => createEngineBridge("sess_v2_demo", authPlugin, bondPlugins, apiBaseUrl),
    [authPlugin, bondPlugins, apiBaseUrl],
  );
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot);
  const events = useSyncExternalStore(bridge.subscribe, bridge.getEvents);
  const state = snapshot.machine.state;
  const activeBond = bondPlugins.find((p) => p.descriptor.navItems.some((n) => n.route === activeRoute));

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex items-center justify-between border-b border-zinc-800 px-5 py-3">
        <div className="flex items-center gap-3">
          <span className="font-mono text-sm font-semibold tracking-tight text-white">
            OpenMA v2 Console
          </span>
          <span className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-[11px] text-zinc-300">
            ILVM + Effect-TS
          </span>
        </div>
        {authPlugin.renderBadge(
          () => bridge.run((h) => h.authenticateFromPlugin),
          state.auth,
        )}
      </header>

      <div className="flex flex-1">
        <aside className="w-56 border-r border-zinc-800 p-3">
          <div className="mb-2 px-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
            Core Kernel
          </div>
          {["/sessions", "/agents", "/memory", "/vaults", "/skills"].map((route) => (
            <button
              key={route}
              type="button"
              onClick={() => setActiveRoute(route)}
              className={`mb-1 block w-full rounded px-2.5 py-1.5 text-left text-xs ${
                activeRoute === route ? "bg-zinc-800 text-white" : "text-zinc-400 hover:bg-zinc-900"
              }`}
            >
              {route.slice(1)}
            </button>
          ))}

          {bondPlugins.length > 0 && (
            <>
              <div className="mb-2 mt-4 px-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Bond Plugins
              </div>
              {bondPlugins.flatMap((plugin) =>
                plugin.descriptor.navItems.map((nav) => (
                  <button
                    key={nav.id}
                    type="button"
                    onClick={() => setActiveRoute(nav.route)}
                    className={`mb-1 block w-full rounded px-2.5 py-1.5 text-left text-xs ${
                      activeRoute === nav.route
                        ? "bg-zinc-800 text-white"
                        : "text-zinc-400 hover:bg-zinc-900"
                    }`}
                  >
                    {nav.label}
                  </button>
                )),
              )}
            </>
          )}
        </aside>

        <main className="flex-1 p-6">
          {activeBond ? (
            activeBond.renderPage()
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
                <div>
                  <h1 className="text-sm font-semibold text-white">
                    Session Stream ({snapshot.sessionId})
                  </h1>
                  <p className="mt-1 font-mono text-xs text-zinc-400">
                    stream={state.stream} · epoch={state.reconnect_epoch} · watermark={state.watermark_seq} · submit={state.submit} · events={events.length}
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => bridge.run((h) => h.connect)}
                    className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
                  >
                    Connect SSE
                  </button>
                  <button
                    type="button"
                    onClick={() => bridge.run((h) => h.submitMessage)}
                    className="rounded bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                  >
                    Send Event
                  </button>
                </div>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                {bondPlugins.map((plugin) => (
                  <div key={plugin.descriptor.id}>
                    {plugin.renderSessionPanel(snapshot.sessionId)}
                  </div>
                ))}
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
