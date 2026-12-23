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

interface KernelSectionDescriptor {
  readonly route: string;
  readonly title: string;
  readonly subtitle: string;
  readonly invariants: ReadonlyArray<string>;
}

const CORE_KERNEL_SECTIONS: ReadonlyArray<KernelSectionDescriptor> = [
  {
    route: "/agents",
    title: "Agents & Versioned Specs",
    subtitle: "Immutable agent revisions ordered by (created_at_ms, id) with ShieldLevel & Budget policies.",
    invariants: [
      "Zero physical pk in API cursors or sort orders (INV-S5)",
      "ShieldLevel lattice monotonicity: child <= parent (INV-S4)",
      "Pure Sans-I/O POMDP kernel compiles to wasm32-unknown-unknown",
    ],
  },
  {
    route: "/memory",
    title: "Memory Stores & FUSE Mounts",
    subtitle: "Versioned workspace memory stores exposed as read/write Priors or sandbox FUSE mounts.",
    invariants: [
      "Strictly inside 16+2 Pure Kernel tables (memory_stores / memories / memory_versions)",
      "Zero FOREIGN KEY clauses across PostgreSQL, MySQL, SQLite, and Cloudflare D1",
      "Content-versioned updates preserve deterministic belief reconstruction",
    ],
  },
  {
    route: "/vaults",
    title: "Vaults & Credential Isolation",
    subtitle: "Short-lived per-route credential resolution with zero secret injection into LLM prompts.",
    invariants: [
      "Credentials resolve inside outer Bonds only at execution time",
      "401/403 auth errors bypass network cooldown for instant recovery (INV-S7)",
      "Zero secret material persisted in session_events EventLog",
    ],
  },
  {
    route: "/skills",
    title: "Skills (POMDP Options)",
    subtitle: "Versioned hierarchical Options <I, pi, beta> with progressive disclosure into Belief.",
    invariants: [
      "Child Option budget cannot exceed parent remaining budget (INV-S4)",
      "Deferred tool schemas load monotonically to preserve Prompt Cache prefix",
      "External tools execute via isomorphic RequiresAction Cold Hibernation",
    ],
  },
];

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
  const activeKernelSection = CORE_KERNEL_SECTIONS.find((s) => s.route === activeRoute);
  const watermarkEntries = Object.entries(snapshot.watermarks);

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
          <span className="rounded bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-400">
            {apiBaseUrl ? `Live: ${apiBaseUrl}` : "Local Scripted Mode"}
          </span>
        </div>
        {authPlugin.renderBadge(
          () => bridge.run((h) => h.authenticateFromPlugin),
          state.auth,
        )}
      </header>

      <div className="flex flex-1">
        <aside className="w-60 border-r border-zinc-800 p-3">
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
                Bond Plugins ({bondPlugins.length})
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
          ) : activeKernelSection ? (
            <section className="space-y-4 rounded-lg border border-zinc-800 bg-zinc-900/60 p-5">
              <div>
                <h1 className="text-sm font-semibold text-white">{activeKernelSection.title}</h1>
                <p className="mt-1 text-xs text-zinc-400">{activeKernelSection.subtitle}</p>
              </div>
              <ul className="space-y-1.5 text-xs text-zinc-300">
                {activeKernelSection.invariants.map((item) => (
                  <li key={item} className="rounded border border-zinc-800/80 bg-zinc-950/60 px-3 py-2 font-mono">
                    {item}
                  </li>
                ))}
              </ul>
            </section>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
                <div>
                  <h1 className="text-sm font-semibold text-white">
                    Session Stream ({snapshot.sessionId})
                  </h1>
                  <p className="mt-1 font-mono text-xs text-zinc-400">
                    stream={state.stream} · epoch={state.reconnect_epoch} · watermark={state.watermark_seq} · submit={state.submit} · approval={state.approval} · events={events.length}
                  </p>
                  {watermarkEntries.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {watermarkEntries.map(([tid, seq]) => (
                        <span
                          key={tid}
                          className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-[11px] text-zinc-300"
                        >
                          {tid}:{seq}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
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
                  {state.submit === "UnknownOutcome" && (
                    <button
                      type="button"
                      onClick={() => bridge.run((h) => h.reconcileAmbiguousSubmit)}
                      className="rounded bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-500"
                    >
                      Reconcile Snapshot
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => bridge.run((h) => h.dropStream)}
                    className="rounded bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-700"
                  >
                    Drop Stream
                  </button>
                  <button
                    type="button"
                    onClick={() => bridge.run((h) => h.close)}
                    className="rounded bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-400 hover:bg-zinc-800"
                  >
                    Close
                  </button>
                </div>
              </div>

              <section className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                    Append-Only EventLog Timeline
                  </h2>
                  <span className="font-mono text-[11px] text-zinc-500">
                    cursor = (thread_id, thread_seq)
                  </span>
                </div>
                {events.length === 0 ? (
                  <p className="mt-3 text-xs text-zinc-500">
                    No events streamed yet. Authenticate and click Connect SSE or Send Event.
                  </p>
                ) : (
                  <div className="mt-3 max-h-64 space-y-1.5 overflow-y-auto font-mono text-xs">
                    {events.map((ev) => (
                      <div
                        key={ev.event_id}
                        className="flex items-center justify-between gap-3 rounded border border-zinc-800/80 bg-zinc-950/60 px-3 py-1.5"
                      >
                        <span className="text-indigo-400">
                          {ev.thread_id}#{ev.thread_seq}
                        </span>
                        <span className="text-zinc-200">{ev.event_type}</span>
                        <span className="truncate text-zinc-500">{JSON.stringify(ev.payload)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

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
