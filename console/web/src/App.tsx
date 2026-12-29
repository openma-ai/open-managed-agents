import {
  type AgentRecordView,
  type BondRecordView,
  type ConsoleEngineSnapshot,
  type CreateAgentInput,
  type CreateSessionInput,
  type LiveEventRecord,
  type ManagedDeltaState,
  type SessionRecordView,
  type SessionStreamEngineHandle,
  createKernelResourcesStore,
  createManagedDeltaState,
  liveEventToManagedFrame,
  makeBondPluginRegistryLayer,
  makeConsoleApiClient,
  makeHttpSessionTransportLayer,
  makeScriptedTransportLayer,
  makeSessionStreamEngine,
  projectEventsToTurns,
  reduceManagedDeltaFrame,
} from "@openma/console-engine";
import { Effect, Layer, SubscriptionRef } from "effect";
import { type FormEvent, useMemo, useState, useSyncExternalStore } from "react";
import { Badge, StatusPill, type StatusTone } from "./components/Badge.tsx";
import {
  AgentIcon,
  BondIcon,
  ChevronRightIcon,
  FilesIcon,
  LayersIcon,
  MemoryIcon,
  MonitorIcon,
  MoonIcon,
  PanelRightIcon,
  PlusIcon,
  RadioIcon,
  RefreshIcon,
  SessionsIcon,
  SidebarIcon,
  SkillsIcon,
  SunIcon,
  UsageIcon,
  VaultIcon,
  WorkflowIcon,
} from "./components/Icons.tsx";
import {
  EnvironmentsPage,
  WorkflowRunsPage,
} from "./components/EnvironmentsAndWorkflowsPages.tsx";
import {
  FilesPage,
  MemoryStoresPage,
  SkillsPage,
  UsagePage,
  VaultsPage,
} from "./components/KernelResourcesPages.tsx";
import { SessionConversation } from "./components/SessionConversation.tsx";
import { type Theme, useTheme } from "./components/theme.ts";
import type { AuthPluginUi, BondPluginUi } from "./plugins/types.ts";

interface AppProps {
  readonly authPlugin: AuthPluginUi;
  readonly bondPlugins: ReadonlyArray<BondPluginUi>;
  readonly apiBaseUrl?: string;
}

interface ControlPlaneState {
  readonly agents: ReadonlyArray<AgentRecordView>;
  readonly sessions: ReadonlyArray<SessionRecordView>;
  readonly bonds: ReadonlyArray<BondRecordView>;
  readonly busy: boolean;
  readonly error: string | null;
  readonly loadedOnce: boolean;
}

interface ControlPlaneStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getState: () => ControlPlaneState;
  readonly refresh: () => void;
  readonly createAgent: (input: CreateAgentInput) => Promise<AgentRecordView | null>;
  readonly createSession: (input: CreateSessionInput) => Promise<SessionRecordView | null>;
}

interface EngineBridge {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => ConsoleEngineSnapshot;
  readonly getEvents: () => ReadonlyArray<LiveEventRecord>;
  readonly getPreviewState: () => ManagedDeltaState;
  readonly getCursor: () => string | undefined;
  readonly run: (
    action: (h: SessionStreamEngineHandle) => Effect.Effect<ConsoleEngineSnapshot, unknown>,
  ) => void;
  readonly submitText: (text: string) => void;
  readonly syncLiveEvents: () => void;
}

const DEMO_AGENTS: ReadonlyArray<AgentRecordView> = [
  {
    workspace_id: "default",
    agent_id: "agt_v2_demo",
    name: "POMDP Shielded Engineer",
    version: 1,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    harness: "pomdp-shielded",
    spec: { shield_level: "strict" },
    created_at_ms: 1766500000000,
    updated_at_ms: 1766500000000,
  },
];

const DEMO_SESSIONS: ReadonlyArray<SessionRecordView> = [
  {
    workspace_id: "default",
    session_id: "sess_v2_demo",
    agent_id: "agt_v2_demo",
    agent_version: 1,
    config: {},
    status: "idle",
    created_at_ms: 1766500001000,
    updated_at_ms: 1766500001000,
  },
];

function createControlPlaneStore(
  authPlugin: AuthPluginUi,
  apiBaseUrl?: string,
): ControlPlaneStore {
  let state: ControlPlaneState = {
    agents: apiBaseUrl ? [] : DEMO_AGENTS,
    sessions: apiBaseUrl ? [] : DEMO_SESSIONS,
    bonds: [],
    busy: false,
    error: null,
    loadedOnce: !apiBaseUrl,
  };
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of listeners) l();
  };
  const client = apiBaseUrl ? makeConsoleApiClient({ baseUrl: apiBaseUrl }) : null;

  const refresh = () => {
    if (!client) return;
    state = { ...state, busy: true, error: null };
    notify();
    const prog = Effect.all({
      agents: client.listAgents,
      sessions: client.listSessions,
      bonds: client.listBonds,
    }).pipe(Effect.provide(authPlugin.layer));

    void Effect.runPromise(prog).then(
      ({ agents, sessions, bonds }) => {
        state = {
          agents,
          sessions,
          bonds,
          busy: false,
          error: null,
          loadedOnce: true,
        };
        notify();
      },
      (err: unknown) => {
        state = {
          ...state,
          busy: false,
          error: err instanceof Error ? err.message : String(err),
          loadedOnce: true,
        };
        notify();
      },
    );
  };

  if (client) {
    queueMicrotask(refresh);
  }

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState: () => state,
    refresh,
    createAgent: async (input) => {
      if (!client) {
        const local: AgentRecordView = {
          workspace_id: "default",
          agent_id: input.agent_id ?? `agt_local_${Date.now()}`,
          name: input.name,
          version: 1,
          provider: input.provider,
          model: input.model,
          harness: input.harness ?? "pomdp-shielded",
          spec: input.spec ?? {},
          created_at_ms: Date.now(),
          updated_at_ms: Date.now(),
        };
        state = { ...state, agents: [local, ...state.agents], error: null };
        notify();
        return local;
      }
      state = { ...state, busy: true, error: null };
      notify();
      try {
        const created = await Effect.runPromise(
          client.createAgent(input).pipe(Effect.provide(authPlugin.layer)),
        );
        state = { ...state, agents: [created, ...state.agents], busy: false, error: null };
        notify();
        return created;
      } catch (err) {
        state = {
          ...state,
          busy: false,
          error: err instanceof Error ? err.message : String(err),
        };
        notify();
        return null;
      }
    },
    createSession: async (input) => {
      if (!client) {
        const local: SessionRecordView = {
          workspace_id: "default",
          session_id: input.session_id ?? `sess_local_${Date.now()}`,
          agent_id: input.agent_id,
          agent_version: 1,
          config: input.config ?? {},
          status: "idle",
          created_at_ms: Date.now(),
          updated_at_ms: Date.now(),
        };
        state = { ...state, sessions: [local, ...state.sessions], error: null };
        notify();
        return local;
      }
      state = { ...state, busy: true, error: null };
      notify();
      try {
        const created = await Effect.runPromise(
          client.createSession(input).pipe(Effect.provide(authPlugin.layer)),
        );
        state = { ...state, sessions: [created, ...state.sessions], busy: false, error: null };
        notify();
        return created;
      } catch (err) {
        state = {
          ...state,
          busy: false,
          error: err instanceof Error ? err.message : String(err),
        };
        notify();
        return null;
      }
    },
  };
}

function createEngineBridge(
  sessionId: string,
  authPlugin: AuthPluginUi,
  bondPlugins: ReadonlyArray<BondPluginUi>,
  apiBaseUrl?: string,
): EngineBridge {
  let events: ReadonlyArray<LiveEventRecord> = [];
  let previewState: ManagedDeltaState = createManagedDeltaState();
  let pendingText = "Run verification check in sandbox";
  const seenEventIds = new Set<string>();
  const listeners = new Set<() => void>();
  const pendingSyncTimers = new Set<number>();
  const scheduleSyncLiveEvents = (delayMs: number) => {
    const timerId = window.setTimeout(() => {
      pendingSyncTimers.delete(timerId);
      if (listeners.size === 0) return;
      syncLiveEvents();
    }, delayMs);
    pendingSyncTimers.add(timerId);
  };
  const notify = () => {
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

  const apiClient = apiBaseUrl ? makeConsoleApiClient({ baseUrl: apiBaseUrl }) : null;
  let lastCursor: string | undefined;

  const transportLayer = apiBaseUrl
    ? makeHttpSessionTransportLayer({
        baseUrl: apiBaseUrl,
        sessionId,
        credentials: authPlugin.credentials,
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
    authPlugin.layer,
    transportLayer,
    makeBondPluginRegistryLayer(bondPlugins.map((p) => p.descriptor)),
  );
  const handle = Effect.runSync(makeSessionStreamEngine(sessionId).pipe(Effect.provide(layer)));
  let current = Effect.runSync(SubscriptionRef.get(handle.snapshotRef));

  const runAction = (
    action: (h: SessionStreamEngineHandle) => Effect.Effect<ConsoleEngineSnapshot, unknown>,
    afterOk?: () => void,
  ) => {
    void Effect.runPromise(action(handle).pipe(Effect.provide(layer))).then(
      (next) => {
        current = next;
        afterOk?.();
        notify();
      },
      () => {
        current = Effect.runSync(SubscriptionRef.get(handle.snapshotRef));
        notify();
      },
    );
  };

  const syncLiveEvents = () => {
    if (!apiClient) return;
    const drainIncremental = Effect.gen(function* () {
      let cursor = lastCursor;
      for (let i = 0; i < 16; i += 1) {
        const res = yield* apiClient.listSessionEventsPage(sessionId, {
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
    }).pipe(Effect.provide(authPlugin.layer));

    void Effect.runPromise(drainIncremental).catch(() => {});
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          for (const timerId of pendingSyncTimers) {
            window.clearTimeout(timerId);
          }
          pendingSyncTimers.clear();
        }
      };
    },
    getSnapshot: () => current,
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
          if (!apiBaseUrl) {
            const seq = events.length + 1;
            mergeEvents([
              {
                workspace_id: "default",
                session_id: sessionId,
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
  };
}

function streamStatusTone(stream: string): StatusTone {
  if (stream === "Live") return "running";
  if (stream === "Connecting" || stream === "Reconnecting") return "rescheduling";
  if (stream === "Closed") return "terminated";
  return "idle";
}

function submitStatusTone(submit: string): StatusTone {
  if (submit === "Idle") return "completed";
  if (submit === "Submitting") return "running";
  if (submit === "UnknownOutcome") return "awaiting";
  return "neutral";
}

function formatClock(ms: number): string {
  if (!ms) return "—";
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function ViewTab({
  label,
  active,
  onClick,
}: {
  readonly label: string;
  readonly active: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`inline-flex cursor-pointer items-center justify-center rounded-md px-2 py-1 text-xs transition-colors ${
        active
          ? "bg-bg-surface font-medium text-fg shadow-xs"
          : "text-fg-muted hover:text-fg"
      }`}
    >
      {label}
    </button>
  );
}

export function App({ authPlugin, bondPlugins, apiBaseUrl }: AppProps) {
  const { theme, setTheme } = useTheme();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [activeRoute, setActiveRoute] = useState<string>("/sessions");
  const [activeSessionId, setActiveSessionId] = useState<string>("sess_v2_demo");
  const [sessionView, setSessionView] = useState<"chat" | "trace">("chat");
  const [traceThreadFilter, setTraceThreadFilter] = useState<string>("all");
  const [showInspector, setShowInspector] = useState(false);
  const [newAgentName, setNewAgentName] = useState("");
  const [newAgentProvider, setNewAgentProvider] = useState("anthropic");
  const [newAgentModel, setNewAgentModel] = useState("claude-sonnet-4-6");
  const [showNewAgentForm, setShowNewAgentForm] = useState(false);

  const controlPlane = useMemo(
    () => createControlPlaneStore(authPlugin, apiBaseUrl),
    [authPlugin, apiBaseUrl],
  );
  const cpState = useSyncExternalStore(
    controlPlane.subscribe,
    controlPlane.getState,
    controlPlane.getState,
  );

  const resourcesStore = useMemo(
    () => createKernelResourcesStore({ authLayer: authPlugin.layer, apiBaseUrl }),
    [authPlugin, apiBaseUrl],
  );
  const resourcesState = useSyncExternalStore(
    resourcesStore.subscribe,
    resourcesStore.getState,
    resourcesStore.getState,
  );

  const bridge = useMemo(
    () => createEngineBridge(activeSessionId, authPlugin, bondPlugins, apiBaseUrl),
    [activeSessionId, authPlugin, bondPlugins, apiBaseUrl],
  );
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot);
  const events = useSyncExternalStore(bridge.subscribe, bridge.getEvents, bridge.getEvents);
  const previewState = useSyncExternalStore(
    bridge.subscribe,
    bridge.getPreviewState,
    bridge.getPreviewState,
  );
  const cursor = useSyncExternalStore(bridge.subscribe, bridge.getCursor, bridge.getCursor);
  const state = snapshot.machine.state;
  const turns = useMemo(
    () => projectEventsToTurns(events, previewState),
    [events, previewState],
  );
  const traceThreadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ev of events) {
      ids.add(ev.thread_id || "main");
    }
    return Array.from(ids).sort((a, b) => (a === "main" ? -1 : b === "main" ? 1 : a.localeCompare(b)));
  }, [events]);
  const filteredTraceEvents = useMemo(
    () =>
      traceThreadFilter === "all"
        ? events
        : events.filter((ev) => (ev.thread_id || "main") === traceThreadFilter),
    [events, traceThreadFilter],
  );
  const subThreadCount = useMemo(
    () => traceThreadIds.filter((tid) => tid !== "main" && tid !== "sthr_primary").length,
    [traceThreadIds],
  );

  const activeBond = bondPlugins.find((p) =>
    p.descriptor.navItems.some((n) => n.route === activeRoute),
  );
  const KERNEL_ROUTE_TITLES: Readonly<Record<string, string>> = {
    "/environments": "Environments & Builds",
    "/workflows": "Workflow Runs",
    "/memory": "Memory Stores",
    "/vaults": "Credential Vaults",
    "/skills": "Skills",
    "/files": "Workspace Files",
    "/usage": "Usage & Governance",
  };
  const activeKernelTitle = KERNEL_ROUTE_TITLES[activeRoute];

  const activeSessionMeta = cpState.sessions.find((s) => s.session_id === activeSessionId);
  const activeAgentMeta = cpState.agents.find(
    (a) => a.agent_id === (activeSessionMeta?.agent_id ?? "agt_v2_demo"),
  );

  const sessionRunning = turns.some((t) => t.status === "running");
  const sessionStatus: StatusTone = sessionRunning
    ? "running"
    : turns.some((t) => t.status === "awaiting")
      ? "awaiting"
      : turns.some((t) => t.status === "errored")
        ? "errored"
        : "idle";

  const handleAuthenticate = () => {
    bridge.run((h) => h.authenticateFromPlugin);
    controlPlane.refresh();
    void resourcesStore.refreshAll();
  };

  const handleSignOut = () => {
    bridge.run((h) => h.expireAuth);
  };

  const handleConnect = () => {
    bridge.run((h) => h.connect);
    controlPlane.refresh();
    void resourcesStore.refreshAll();
  };

  const handleCreateAgent = async (e: FormEvent) => {
    e.preventDefault();
    if (!newAgentName.trim()) return;
    const created = await controlPlane.createAgent({
      name: newAgentName.trim(),
      provider: newAgentProvider.trim() || "anthropic",
      model: newAgentModel.trim() || "claude-sonnet-4-6",
    });
    if (created) {
      setNewAgentName("");
      setShowNewAgentForm(false);
    }
  };

  const handleCreateSession = async () => {
    const targetAgentId = cpState.agents[0]?.agent_id ?? "agt_v2_demo";
    const created = await controlPlane.createSession({ agent_id: targetAgentId });
    if (created) {
      setActiveSessionId(created.session_id);
      setActiveRoute("/sessions");
    }
  };

  const routeTitle = activeBond
    ? activeBond.descriptor.displayName
    : activeKernelTitle
      ? activeKernelTitle
      : activeRoute === "/agents"
        ? "Agents"
        : "Sessions";

  const themeOptions: ReadonlyArray<{ id: Theme; label: string; Icon: typeof SunIcon }> = [
    { id: "light", label: "Light", Icon: SunIcon },
    { id: "dark", label: "Dark", Icon: MoonIcon },
    { id: "system", label: "System", Icon: MonitorIcon },
  ];

  const isSessionDetailRoute = !activeBond && !activeKernelTitle && activeRoute === "/sessions";

  return (
    <div
      className="console-shell"
      data-sidebar-state={sidebarOpen ? "desktop-full" : "desktop-hidden"}
    >
      <div className="console-sidebar-rail">
        <aside className="console-sidebar" aria-label="Workspace navigation">
          <div className="console-sidebar-tenant">
            <div className="console-sidebar-brand">
              <img src="/logo.svg" alt="OpenMA" className="size-4 shrink-0" />
              <span className="truncate font-display text-sm font-semibold tracking-tight text-fg">
                OpenMA
              </span>
              <span className="rounded bg-brand-subtle px-1.5 py-0.5 font-mono text-[10px] font-semibold text-brand">
                v2
              </span>
            </div>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="console-sidebar-icon-btn"
              title="Collapse sidebar"
              aria-label="Collapse sidebar"
            >
              <SidebarIcon className="size-4" />
            </button>
          </div>

          <nav className="console-sidebar-nav" aria-label="Console routes">
            <section className="console-sidebar-group">
              <div className="console-sidebar-group-label">Managed Agents</div>
              <button
                type="button"
                onClick={() => setActiveRoute("/sessions")}
                className="console-sidebar-row"
                data-active={activeRoute === "/sessions" || undefined}
              >
                <SessionsIcon className="size-4" />
                <span className="console-sidebar-row-label">Sessions</span>
                {cpState.sessions.length > 0 && (
                  <span className="font-mono text-[11px] text-fg-subtle">
                    {cpState.sessions.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveRoute("/agents");
                  if (!cpState.loadedOnce) controlPlane.refresh();
                }}
                className="console-sidebar-row"
                data-active={activeRoute === "/agents" || undefined}
              >
                <AgentIcon className="size-4" />
                <span className="console-sidebar-row-label">Agents</span>
                {cpState.agents.length > 0 && (
                  <span className="font-mono text-[11px] text-fg-subtle">
                    {cpState.agents.length}
                  </span>
                )}
              </button>
            </section>

            <section className="console-sidebar-group">
              <div className="console-sidebar-group-label">Core Kernel</div>
              {[
                {
                  route: "/environments",
                  label: "Environments",
                  Icon: LayersIcon,
                  count: resourcesState.environments.length,
                },
                {
                  route: "/workflows",
                  label: "Workflow Runs",
                  Icon: WorkflowIcon,
                  count: resourcesState.workflowRuns.length,
                },
                {
                  route: "/memory",
                  label: "Memory Stores",
                  Icon: MemoryIcon,
                  count: resourcesState.memoryStores.length,
                },
                {
                  route: "/vaults",
                  label: "Credential Vaults",
                  Icon: VaultIcon,
                  count: resourcesState.vaults.length,
                },
                {
                  route: "/skills",
                  label: "Skills",
                  Icon: SkillsIcon,
                  count: resourcesState.skills.length,
                },
                {
                  route: "/files",
                  label: "Files",
                  Icon: FilesIcon,
                  count: resourcesState.files.length,
                },
                {
                  route: "/usage",
                  label: "Usage & Governance",
                  Icon: UsageIcon,
                  count: resourcesState.usage.totals.events_count,
                },
              ].map(({ route, label, Icon, count }) => (
                <button
                  key={route}
                  type="button"
                  onClick={() => {
                    setActiveRoute(route);
                    if (!resourcesState.loadedOnce) {
                      void resourcesStore.refreshAll();
                    }
                  }}
                  className="console-sidebar-row"
                  data-active={activeRoute === route || undefined}
                >
                  <Icon className="size-4" />
                  <span className="console-sidebar-row-label">{label}</span>
                  {count > 0 && (
                    <span className="font-mono text-[11px] text-fg-subtle">{count}</span>
                  )}
                </button>
              ))}
            </section>

            {bondPlugins.length > 0 && (
              <section className="console-sidebar-group">
                <div className="console-sidebar-group-label">
                  Bond Plugins ({bondPlugins.length})
                </div>
                {bondPlugins.flatMap((plugin) =>
                  plugin.descriptor.navItems.map((nav) => (
                    <button
                      key={nav.id}
                      type="button"
                      onClick={() => setActiveRoute(nav.route)}
                      className="console-sidebar-row"
                      data-active={activeRoute === nav.route || undefined}
                    >
                      <BondIcon className="size-4" />
                      <span className="console-sidebar-row-label">{nav.label}</span>
                    </button>
                  )),
                )}
              </section>
            )}
          </nav>

          <footer className="console-sidebar-footer">
            <div
              className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-bg p-0.5"
              role="group"
              aria-label="Color theme"
            >
              {themeOptions.map(({ id, label, Icon }) => {
                const active = theme === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTheme(id)}
                    aria-pressed={active}
                    className={`flex cursor-pointer items-center justify-center gap-1 rounded-md py-1 text-[11px] font-medium transition-colors ${
                      active
                        ? "bg-bg-surface text-fg shadow-xs"
                        : "text-fg-muted hover:text-fg"
                    }`}
                  >
                    <Icon className="size-3.5" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex items-center justify-between px-1 font-mono text-[11px] text-fg-subtle">
              <span className="truncate">
                {apiBaseUrl ? apiBaseUrl.replace(/^https?:\/\//, "") : "scripted-mode"}
              </span>
              <span className="shrink-0 text-brand">ILVM</span>
            </div>
          </footer>
        </aside>
      </div>

      <div className="console-workspace">
        <div className="console-route-surface">
          <header className="console-topbar">
            <div className="flex min-w-0 items-center gap-2">
              {!sidebarOpen && (
                <button
                  type="button"
                  onClick={() => setSidebarOpen(true)}
                  className="console-sidebar-icon-btn"
                  title="Expand sidebar"
                  aria-label="Expand sidebar"
                >
                  <SidebarIcon className="size-4" />
                </button>
              )}
              <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-xs">
                <span className="font-medium text-fg-muted">OpenMA</span>
                <ChevronRightIcon className="size-3.5 shrink-0 text-fg-subtle" />
                <span className="font-medium text-fg">{routeTitle}</span>
                {isSessionDetailRoute && (
                  <>
                    <ChevronRightIcon className="size-3.5 shrink-0 text-fg-subtle" />
                    <span className="truncate font-mono text-fg-muted">{snapshot.sessionId}</span>
                  </>
                )}
              </nav>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <StatusPill
                status={streamStatusTone(state.stream)}
                label={`Stream · ${state.stream}`}
              />
              {authPlugin.renderBadge(handleAuthenticate, state.auth, handleSignOut)}
            </div>
          </header>

          {isSessionDetailRoute ? (
            <main className="relative flex min-h-0 flex-1 overflow-hidden bg-bg">
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                {/* Floating top-right session card (sits cleanly in open right margin on xl,
                    aligns top-right on narrower viewports, and expands into Inspector drawer). */}
                {!showInspector && (
                  <section
                    aria-label="Session header card"
                    className="z-10 mx-4 mt-3 w-[276px] self-end rounded-xl border border-border/80 bg-bg-surface/92 p-3 shadow-card-soft backdrop-blur-md xl:absolute xl:top-4 xl:right-4 xl:m-0"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h1 className="truncate font-display text-sm font-semibold text-fg">
                          {activeAgentMeta?.name ?? snapshot.sessionId}
                        </h1>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-fg-subtle">
                          {snapshot.sessionId}
                        </div>
                      </div>
                      <StatusPill status={sessionStatus} />
                    </div>

                    {cpState.sessions.length > 1 && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {cpState.sessions.map((s) => (
                          <button
                            key={s.session_id}
                            type="button"
                            onClick={() => setActiveSessionId(s.session_id)}
                            className={`cursor-pointer rounded px-1.5 py-0.5 font-mono text-[11px] transition-colors ${
                              s.session_id === activeSessionId
                                ? "bg-bg font-medium text-fg shadow-xs"
                                : "text-fg-subtle hover:bg-bg/60 hover:text-fg"
                            }`}
                          >
                            {s.session_id}
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <Badge
                        icon={<AgentIcon className="size-3.5" />}
                        label={activeAgentMeta?.agent_id ?? "agt_v2_demo"}
                        onClick={() => setActiveRoute("/agents")}
                      />
                      <Badge
                        icon={<BondIcon className="size-3.5" />}
                        label={`${bondPlugins.length} Bonds`}
                        onClick={() => setShowInspector(true)}
                      />
                      <Badge
                        label={`${events.length} Events`}
                        title={cursor ? `Opaque CMA cursor: ${cursor}` : "Server-authoritative event log"}
                      />
                      {subThreadCount > 0 && (
                        <Badge
                          label={`${subThreadCount} Sub-Threads`}
                          onClick={() => setSessionView("trace")}
                        />
                      )}
                    </div>

                    <div
                      role="tablist"
                      aria-label="Session view"
                      className="mt-2.5 grid grid-cols-2 gap-1 rounded-lg border border-border/70 bg-bg p-0.5"
                    >
                      <ViewTab
                        label="Conversation"
                        active={sessionView === "chat"}
                        onClick={() => setSessionView("chat")}
                      />
                      <ViewTab
                        label={`Trace (${events.length})`}
                        active={sessionView === "trace"}
                        onClick={() => setSessionView("trace")}
                      />
                    </div>

                    <div className="mt-2.5 flex items-center justify-between gap-1.5 border-t border-border/60 pt-2">
                      <div className="flex items-center gap-1">
                        {state.stream !== "Live" ? (
                          <button
                            type="button"
                            onClick={handleConnect}
                            className="console-pill-btn console-pill-btn--brand h-7 px-2.5 text-xs"
                          >
                            <RadioIcon className="size-3.5" />
                            Connect
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => bridge.syncLiveEvents()}
                            title="Sync events"
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-fg-muted transition-colors hover:bg-bg hover:text-fg"
                          >
                            <RefreshIcon className="size-3.5" />
                            Sync
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleCreateSession()}
                          title="New session"
                          className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-fg-muted transition-colors hover:bg-bg hover:text-fg"
                        >
                          <PlusIcon className="size-3.5" />
                          New
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={() => setShowInspector(true)}
                        title="Expand session inspector"
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-fg-muted transition-colors hover:bg-bg hover:text-fg"
                      >
                        <PanelRightIcon className="size-3.5" />
                        Inspector
                      </button>
                    </div>
                  </section>
                )}

                {sessionView === "chat" ? (
                  <SessionConversation
                    turns={turns}
                    streamState={state.stream}
                    authState={state.auth}
                    submitState={state.submit}
                    onAuthenticate={handleAuthenticate}
                    onConnect={handleConnect}
                    onReconcile={() => bridge.run((h) => h.reconcileAmbiguousSubmit)}
                    onSendMessage={(text) => bridge.submitText(text)}
                  />
                ) : (
                  <div
                    className={`min-h-0 flex-1 overflow-y-auto px-5 py-4 ${
                      !showInspector ? "xl:pr-[312px]" : ""
                    }`}
                  >
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
                        <span className="font-mono">{filteredTraceEvents.length} events</span>
                        <span>·</span>
                        <span className="font-mono">cursor = (thread_id, thread_seq)</span>
                        {traceThreadIds.length > 1 && (
                          <div className="flex flex-wrap items-center gap-1 pl-1">
                            <button
                              type="button"
                              onClick={() => setTraceThreadFilter("all")}
                              className={`cursor-pointer rounded px-1.5 py-0.5 font-mono text-[11px] transition-colors ${
                                traceThreadFilter === "all"
                                  ? "bg-brand-subtle font-medium text-brand"
                                  : "bg-bg-surface text-fg-muted hover:text-fg"
                              }`}
                            >
                              all ({traceThreadIds.length})
                            </button>
                            {traceThreadIds.map((tid) => (
                              <button
                                key={tid}
                                type="button"
                                onClick={() => setTraceThreadFilter(tid)}
                                className={`cursor-pointer rounded px-1.5 py-0.5 font-mono text-[11px] transition-colors ${
                                  traceThreadFilter === tid
                                    ? "bg-brand-subtle font-medium text-brand"
                                    : "bg-bg-surface text-fg-muted hover:text-fg"
                                }`}
                              >
                                {tid}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => bridge.run((h) => h.dropStream)}
                          className="console-pill-btn"
                        >
                          Drop Stream
                        </button>
                        {state.submit === "UnknownOutcome" && (
                          <button
                            type="button"
                            onClick={() => bridge.run((h) => h.reconcileAmbiguousSubmit)}
                            className="console-pill-btn console-pill-btn--warning"
                          >
                            Reconcile
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="console-data-table-wrap">
                      <table className="console-data-table">
                        <thead className="console-data-head">
                          <tr>
                            <th className="w-[13%]">Cursor</th>
                            <th className="w-[24%]">Event Type</th>
                            <th className="w-[51%]">Payload</th>
                            <th className="w-[12%] text-right">Time</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredTraceEvents.length === 0 ? (
                            <tr className="console-data-row">
                              <td colSpan={4} className="text-center text-fg-muted">
                                No events in EventLog yet.
                              </td>
                            </tr>
                          ) : (
                            filteredTraceEvents.map((ev) => (
                              <tr key={ev.event_id} className="console-data-row">
                                <td className="font-mono text-xs font-medium text-brand">
                                  {ev.thread_id}#{ev.thread_seq}
                                </td>
                                <td className="truncate font-mono text-xs text-fg">
                                  {ev.event_type}
                                </td>
                                <td className="truncate font-mono text-xs text-fg-muted">
                                  {JSON.stringify(ev.payload)}
                                </td>
                                <td className="text-right font-mono text-[11px] text-fg-subtle">
                                  {formatClock(ev.created_at_ms)}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>

              {/* Expanded right Inspector drawer (replaces the compact top-right card cleanly) */}
              {showInspector && (
                <aside
                  className="w-[348px] shrink-0 space-y-3 overflow-y-auto border-l border-border/70 bg-bg p-4"
                  aria-label="Session inspector"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <h2 className="truncate font-display text-sm font-semibold text-fg">
                        {activeAgentMeta?.name ?? snapshot.sessionId}
                      </h2>
                      <div className="truncate font-mono text-[11px] text-fg-subtle">
                        {snapshot.sessionId}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowInspector(false)}
                      title="Collapse to card"
                      aria-label="Collapse inspector"
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md bg-bg-surface px-2 text-xs text-fg-muted hover:bg-bg-bubble hover:text-fg"
                    >
                      <PanelRightIcon className="size-3.5" />
                      Close
                    </button>
                  </div>

                  <div
                    role="tablist"
                    aria-label="Session view"
                    className="grid grid-cols-2 gap-1 rounded-lg border border-border/70 bg-bg-surface p-0.5"
                  >
                    <ViewTab
                      label="Conversation"
                      active={sessionView === "chat"}
                      onClick={() => setSessionView("chat")}
                    />
                    <ViewTab
                      label={`Trace (${events.length})`}
                      active={sessionView === "trace"}
                      onClick={() => setSessionView("trace")}
                    />
                  </div>

                  <section className="console-property-group">
                    <h3 className="console-property-group-title">Session Telemetry</h3>
                    <dl className="console-property-list">
                      <div className="console-property-row">
                        <dt>Stream</dt>
                        <dd>
                          <StatusPill
                            status={streamStatusTone(state.stream)}
                            label={state.stream}
                          />
                        </dd>
                      </div>
                      <div className="console-property-row">
                        <dt>Auth</dt>
                        <dd className="font-mono text-xs">{state.auth}</dd>
                      </div>
                      <div className="console-property-row">
                        <dt>Submit</dt>
                        <dd>
                          <StatusPill
                            status={submitStatusTone(state.submit)}
                            label={state.submit}
                          />
                        </dd>
                      </div>
                      <div className="console-property-row">
                        <dt>Approval</dt>
                        <dd className="font-mono text-xs">{state.approval}</dd>
                      </div>
                      <div className="console-property-row">
                        <dt>Reconnect Epoch</dt>
                        <dd className="font-mono text-xs">{state.reconnect_epoch}</dd>
                      </div>
                      <div className="console-property-row">
                        <dt>Cursor</dt>
                        <dd className="font-mono text-xs truncate" title={cursor ?? "none"}>
                          {cursor ? `${cursor.slice(0, 18)}…` : "—"}
                        </dd>
                      </div>
                      <div className="console-property-row">
                        <dt>Events</dt>
                        <dd className="font-mono text-xs">{events.length}</dd>
                      </div>
                    </dl>
                  </section>

                  <section className="console-property-group space-y-2">
                    <h3 className="console-property-group-title">Thread Lifecycle Actions</h3>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={resourcesState.busy}
                        onClick={() =>
                          void resourcesStore
                            .compactSession(snapshot.sessionId, { reason: "console_manual_compact" })
                            .then(() => bridge.syncLiveEvents())
                        }
                        className="console-pill-btn"
                      >
                        Compact (INV-S11)
                      </button>
                      <button
                        type="button"
                        disabled={resourcesState.busy}
                        onClick={() =>
                          void resourcesStore.offloadThread(snapshot.sessionId, { mode: "active" })
                        }
                        className="console-pill-btn"
                      >
                        Cold Offload
                      </button>
                      <button
                        type="button"
                        disabled={resourcesState.busy}
                        onClick={() =>
                          void resourcesStore.offloadThread(snapshot.sessionId, { mode: "freeze" })
                        }
                        className="console-pill-btn"
                      >
                        Dormant Freeze
                      </button>
                    </div>
                    {resourcesState.notice && (
                      <div className="rounded border border-brand/30 bg-brand-subtle px-2 py-1 text-[11px] text-brand">
                        {resourcesState.notice}
                      </div>
                    )}
                    {resourcesState.error && (
                      <div className="rounded border border-danger/30 bg-danger-subtle px-2 py-1 text-[11px] text-danger">
                        {resourcesState.error}
                      </div>
                    )}
                  </section>

                  {bondPlugins.map((plugin) => (
                    <div key={plugin.descriptor.id}>
                      {plugin.renderSessionPanel(snapshot.sessionId)}
                    </div>
                  ))}
                </aside>
              )}
            </main>
          ) : (
            <main className="console-route-main">
              {activeBond ? (
                activeBond.renderPage()
              ) : activeRoute === "/environments" ? (
                <EnvironmentsPage state={resourcesState} store={resourcesStore} />
              ) : activeRoute === "/workflows" ? (
                <WorkflowRunsPage
                  state={resourcesState}
                  store={resourcesStore}
                  sessions={cpState.sessions}
                />
              ) : activeRoute === "/vaults" ? (
                <VaultsPage state={resourcesState} store={resourcesStore} />
              ) : activeRoute === "/memory" ? (
                <MemoryStoresPage state={resourcesState} store={resourcesStore} />
              ) : activeRoute === "/skills" ? (
                <SkillsPage state={resourcesState} store={resourcesStore} />
              ) : activeRoute === "/files" ? (
                <FilesPage state={resourcesState} store={resourcesStore} />
              ) : activeRoute === "/usage" ? (
                <UsagePage state={resourcesState} store={resourcesStore} />
              ) : (
                <div className="console-detail-layout">
                  <div className="console-detail-stack max-w-5xl">
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div className="console-detail-title-block">
                        <h1>Agents &amp; Versioned Specs</h1>
                        <p>
                          Immutable agent revisions ordered strictly by{" "}
                          <span className="font-mono">(created_at_ms, id)</span> with ShieldLevel
                          lattice enforcement and pluggable Bond policies.
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => controlPlane.refresh()}
                          className="console-pill-btn"
                        >
                          <RefreshIcon className="size-3.5" />
                          Refresh
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowNewAgentForm((v) => !v)}
                          className="console-pill-btn console-pill-btn--brand"
                        >
                          <PlusIcon className="size-3.5" />
                          New Agent
                        </button>
                      </div>
                    </div>

                    {showNewAgentForm && (
                      <form
                        onSubmit={(e) => void handleCreateAgent(e)}
                        className="console-property-group space-y-3"
                      >
                        <h2 className="console-property-group-title">Create Agent Revision</h2>
                        <div className="grid gap-3 sm:grid-cols-3">
                          <label className="space-y-1 text-xs text-fg-muted">
                            <span>Name</span>
                            <input
                              type="text"
                              required
                              value={newAgentName}
                              onChange={(e) => setNewAgentName(e.target.value)}
                              placeholder="Shielded Code Reviewer"
                              className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-fg"
                            />
                          </label>
                          <label className="space-y-1 text-xs text-fg-muted">
                            <span>Provider</span>
                            <input
                              type="text"
                              value={newAgentProvider}
                              onChange={(e) => setNewAgentProvider(e.target.value)}
                              className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                            />
                          </label>
                          <label className="space-y-1 text-xs text-fg-muted">
                            <span>Model</span>
                            <input
                              type="text"
                              value={newAgentModel}
                              onChange={(e) => setNewAgentModel(e.target.value)}
                              className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                            />
                          </label>
                        </div>
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setShowNewAgentForm(false)}
                            className="console-pill-btn"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            className="console-pill-btn console-pill-btn--brand"
                          >
                            Create Agent
                          </button>
                        </div>
                      </form>
                    )}

                    {cpState.error && (
                      <div className="rounded-lg border border-danger/30 bg-danger-subtle px-3 py-2 text-xs text-danger">
                        {cpState.error}
                      </div>
                    )}

                    <div className="console-data-table-wrap">
                      <table className="console-data-table">
                        <thead className="console-data-head">
                          <tr>
                            <th className="w-[26%]">Name</th>
                            <th className="w-[24%]">Agent ID</th>
                            <th className="w-[26%]">Provider / Model</th>
                            <th className="w-[14%]">Harness</th>
                            <th className="w-[10%]">Rev</th>
                          </tr>
                        </thead>
                        <tbody>
                          {cpState.agents.length === 0 ? (
                            <tr className="console-data-row">
                              <td colSpan={5} className="text-center text-fg-muted">
                                No agents loaded yet. Click Refresh or Authenticate first.
                              </td>
                            </tr>
                          ) : (
                            cpState.agents.map((agt) => (
                              <tr key={agt.agent_id} className="console-data-row is-interactive">
                                <td className="truncate font-medium text-fg">{agt.name}</td>
                                <td className="truncate font-mono text-xs text-fg-muted">
                                  {agt.agent_id}
                                </td>
                                <td className="truncate font-mono text-xs text-fg-muted">
                                  {agt.provider} / {agt.model}
                                </td>
                                <td>
                                  <Badge label={agt.harness} />
                                </td>
                                <td className="font-mono text-xs text-fg-subtle">v{agt.version}</td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}
            </main>
          )}
        </div>
      </div>
    </div>
  );
}
