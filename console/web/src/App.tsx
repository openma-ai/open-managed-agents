import {
  type AgentRecordView,
  type BondRecordView,
  type ConsoleEngineSnapshot,
  type CreateAgentInput,
  type CreateSessionInput,
  type LiveEventRecord,
  type SessionRecordView,
  type SessionStreamEngineHandle,
  makeBondPluginRegistryLayer,
  makeConsoleApiClient,
  makeHttpSessionTransportLayer,
  makeScriptedTransportLayer,
  makeSessionStreamEngine,
} from "@openma/console-engine";
import { Effect, Layer, SubscriptionRef } from "effect";
import { type FormEvent, useMemo, useState, useSyncExternalStore } from "react";
import { Badge, StatusPill, type StatusTone } from "./components/Badge.tsx";
import {
  AgentIcon,
  BondIcon,
  ChevronRightIcon,
  MemoryIcon,
  MonitorIcon,
  MoonIcon,
  PlusIcon,
  RadioIcon,
  RefreshIcon,
  SendIcon,
  SessionsIcon,
  SidebarIcon,
  SkillsIcon,
  SunIcon,
  TerminalIcon,
  VaultIcon,
} from "./components/Icons.tsx";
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
  readonly run: (
    action: (h: SessionStreamEngineHandle) => Effect.Effect<ConsoleEngineSnapshot, unknown>,
  ) => void;
  readonly submitText: (text: string) => void;
  readonly syncLiveEvents: () => void;
}

interface KernelSectionDescriptor {
  readonly route: string;
  readonly label: string;
  readonly title: string;
  readonly subtitle: string;
  readonly kpis: ReadonlyArray<readonly [string, string, string]>;
  readonly invariants: ReadonlyArray<readonly [string, string]>;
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

const CORE_KERNEL_SECTIONS: ReadonlyArray<KernelSectionDescriptor> = [
  {
    route: "/memory",
    label: "Memory Stores",
    title: "Memory Stores & FUSE Mounts",
    subtitle:
      "Versioned workspace memory stores exposed deterministically as read/write Belief Priors or sandbox FUSE mounts.",
    kpis: [
      ["Core Tables", "3", "memory_stores / memories / versions"],
      ["Foreign Keys", "0", "Zero FK across PG, MySQL, SQLite, D1"],
      ["Ordering Key", "(ts, id)", "Physical pk never exposed to API"],
      ["Mount Mode", "FUSE", "Lazy sandbox projection"],
    ],
    invariants: [
      ["INV-S5", "Zero physical pk in API cursors or resource display ordering"],
      ["Storage Parity", "Identical 6-CAS behavior across PostgreSQL 16, MySQL 8.0, SQLite & D1"],
      ["Belief Replay", "Content-versioned updates preserve deterministic belief reconstruction"],
    ],
  },
  {
    route: "/vaults",
    label: "Credential Vaults",
    title: "Vaults & Credential Isolation",
    subtitle:
      "Short-lived per-route credential resolution scoped to outer Bonds with zero secret material injected into LLM prompts or EventLog.",
    kpis: [
      ["Prompt Leakage", "0 B", "Secrets never serialized into beliefs"],
      ["Auth Recovery", "0 s", "401/403 bypasses 30s network cooldown"],
      ["Token Scope", "Per-Bond", "Cryptographically separated from sandbox"],
      ["Core Coupling", "None", "Credentials resolved in outer Bonds only"],
    ],
    invariants: [
      ["INV-S7", "401/403 auth errors bypass network cooldown for instant Vault rotation recovery"],
      ["Zero Secret Log", "session_events stores opaque call references, never raw credentials"],
      ["Least Privilege", "Each Bond receives scoped short-lived headers for one target route"],
    ],
  },
  {
    route: "/skills",
    label: "Skills (Options)",
    title: "Skills (Hierarchical POMDP Options)",
    subtitle:
      "Versioned hierarchical Options <I, pi, beta> with progressive disclosure into Belief and monotonic Prompt Cache prefix freezing.",
    kpis: [
      ["Abstraction", "<I, pi, beta>", "Formal semi-MDP Option tuple"],
      ["Budget Guard", "child <= parent", "Strict ShieldLevel & budget lattice"],
      ["Tool Loading", "Monotonic", "tool_search preserves Prompt Cache"],
      ["Long Actions", "Cold Pause", "Unified RequiresAction hibernation"],
    ],
    invariants: [
      ["INV-S4", "Child Option ShieldLevel and Budget strictly bounded by parent state"],
      ["Prompt Cache", "Deferred schemas append monotonically without breaking frozen prefix"],
      ["Isomorphic Pause", "External MCP/Env/CodeMode tools hibernate via RequiresAction"],
    ],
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
  let pendingText = "Run verification check in sandbox";
  const seenEventIds = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of listeners) l();
  };

  const mergeEvents = (incoming: ReadonlyArray<LiveEventRecord>) => {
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
      next.sort((a, b) => a.thread_seq - b.thread_seq || a.created_at_ms - b.created_at_ms);
      events = next;
      notify();
    }
  };

  const apiClient = apiBaseUrl ? makeConsoleApiClient({ baseUrl: apiBaseUrl }) : null;

  const transportLayer = apiBaseUrl
    ? makeHttpSessionTransportLayer({
        baseUrl: apiBaseUrl,
        sessionId,
        nextMessagePayload: () => ({ text: pendingText }),
        onEventsReceived: mergeEvents,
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
    void Effect.runPromise(
      apiClient.listSessionEvents(sessionId).pipe(Effect.provide(authPlugin.layer)),
    ).then(mergeEvents, () => {});
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => current,
    getEvents: () => events,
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
            // Pull follow-up brain events shortly after POST commits
            window.setTimeout(syncLiveEvents, 350);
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

function extractText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.content === "string") return rec.content;
    if (rec.content && typeof rec.content === "object") {
      if (Array.isArray(rec.content)) {
        const joined = rec.content
          .map((block) =>
            block && typeof block === "object" && "text" in block && typeof block.text === "string"
              ? block.text
              : "",
          )
          .filter(Boolean)
          .join("\n");
        if (joined) return joined;
      } else {
        const nested = rec.content as Record<string, unknown>;
        if (typeof nested.text === "string") return nested.text;
      }
    }
    if (typeof rec.output === "string") return rec.output;
    if (typeof rec.stdout === "string") return rec.stdout;
    if (typeof rec.message === "string") return rec.message;
  }
  return JSON.stringify(payload);
}

function EventTranscriptItem({ event }: { readonly event: LiveEventRecord }) {
  const payloadObj =
    event.payload && typeof event.payload === "object"
      ? (event.payload as Record<string, unknown>)
      : null;

  if (event.event_type === "user.message") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[82%] rounded-xl border border-border bg-bg-bubble px-3.5 py-2.5 text-fg shadow-xs">
          <div className="mb-1 flex items-center justify-between gap-3 font-mono text-[11px] text-fg-subtle">
            <span>user · {event.thread_id}#{event.thread_seq}</span>
            <span>{formatClock(event.created_at_ms)}</span>
          </div>
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-fg">
            {extractText(event.payload)}
          </p>
        </div>
      </div>
    );
  }

  if (event.event_type === "agent.message" || event.event_type === "agent.thinking") {
    const isThinking = event.event_type === "agent.thinking";
    const steps =
      typeof payloadObj?.budget_spent_steps === "number" ? payloadObj.budget_spent_steps : null;
    const leaseEpoch =
      typeof payloadObj?.env_lease_epoch === "number" ? payloadObj.env_lease_epoch : null;
    return (
      <div className="rounded-xl border border-border bg-bg px-4 py-3 shadow-xs">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <img src="/logo.svg" alt="" className="size-3.5 shrink-0" />
            <span className="font-display text-sm font-semibold text-fg">
              {isThinking ? "Agent Reasoning" : "Agent Response"}
            </span>
            <Badge label={`${event.thread_id}#${event.thread_seq}`} />
          </div>
          <span className="font-mono text-[11px] text-fg-subtle">
            {formatClock(event.created_at_ms)}
          </span>
        </div>
        <p
          className={`break-words whitespace-pre-wrap text-sm leading-relaxed ${
            isThinking ? "italic text-fg-muted" : "text-fg"
          }`}
        >
          {extractText(event.payload)}
        </p>
        {(steps !== null || leaseEpoch !== null) && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
            {steps !== null && <Badge label={`steps:${steps}`} />}
            {leaseEpoch !== null && <Badge label={`env_epoch:${leaseEpoch}`} />}
          </div>
        )}
      </div>
    );
  }

  if (event.event_type.includes("tool")) {
    const toolName =
      typeof payloadObj?.name === "string"
        ? payloadObj.name
        : typeof payloadObj?.tool_name === "string"
          ? payloadObj.tool_name
          : event.event_type;
    const isResult = event.event_type.includes("result");
    const isError = payloadObj?.is_error === true || payloadObj?.status === "error";
    return (
      <details className="group rounded-lg border border-border bg-bg-surface/70">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-bg-surface">
          <div className="flex min-w-0 items-center gap-2">
            <ChevronRightIcon className="size-3.5 shrink-0 text-fg-subtle transition-transform group-open:rotate-90" />
            <TerminalIcon className="size-3.5 shrink-0 text-fg-muted" />
            <span className="truncate font-mono font-medium text-fg">{toolName}</span>
            <span className="font-mono text-[11px] text-fg-subtle">{event.event_type}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <StatusPill
              status={isError ? "errored" : isResult ? "completed" : "awaiting"}
              label={isError ? "Failed" : isResult ? "Result" : "Dispatch"}
            />
            <span className="font-mono text-[11px] text-fg-subtle">
              {event.thread_id}#{event.thread_seq}
            </span>
          </div>
        </summary>
        <div className="border-t border-border px-3 py-2.5">
          <pre className="max-h-56 overflow-auto rounded bg-bg p-2.5 font-mono text-[11px] leading-relaxed text-fg-muted">
            {JSON.stringify(event.payload, null, 2)}
          </pre>
        </div>
      </details>
    );
  }

  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-bg-surface/40 px-3 py-1.5 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <Badge label={`${event.thread_id}#${event.thread_seq}`} />
        <span className="shrink-0 font-mono font-medium text-fg-muted">{event.event_type}</span>
        <span className="min-w-0 truncate font-mono text-[11px] text-fg-subtle">
          {JSON.stringify(event.payload)}
        </span>
      </div>
      <span className="shrink-0 font-mono text-[11px] text-fg-subtle">
        {formatClock(event.created_at_ms)}
      </span>
    </div>
  );
}

export function App({ authPlugin, bondPlugins, apiBaseUrl }: AppProps) {
  const { theme, setTheme } = useTheme();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [activeRoute, setActiveRoute] = useState<string>("/sessions");
  const [activeSessionId, setActiveSessionId] = useState<string>("sess_v2_demo");
  const [timelineMode, setTimelineMode] = useState<"transcript" | "eventlog">("transcript");
  const [composerText, setComposerText] = useState("");
  const [newAgentName, setNewAgentName] = useState("");
  const [newAgentProvider, setNewAgentProvider] = useState("anthropic");
  const [newAgentModel, setNewAgentModel] = useState("claude-sonnet-4-6");
  const [showNewAgentForm, setShowNewAgentForm] = useState(false);

  const controlPlane = useMemo(
    () => createControlPlaneStore(authPlugin, apiBaseUrl),
    [authPlugin, apiBaseUrl],
  );
  const cpState = useSyncExternalStore(controlPlane.subscribe, controlPlane.getState);

  const bridge = useMemo(
    () => createEngineBridge(activeSessionId, authPlugin, bondPlugins, apiBaseUrl),
    [activeSessionId, authPlugin, bondPlugins, apiBaseUrl],
  );
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot);
  const events = useSyncExternalStore(bridge.subscribe, bridge.getEvents);
  const state = snapshot.machine.state;

  const activeBond = bondPlugins.find((p) =>
    p.descriptor.navItems.some((n) => n.route === activeRoute),
  );
  const activeKernelSection = CORE_KERNEL_SECTIONS.find((s) => s.route === activeRoute);

  const effectiveWatermarks: Record<string, number> = { ...snapshot.watermarks };
  for (const ev of events) {
    effectiveWatermarks[ev.thread_id] = Math.max(
      effectiveWatermarks[ev.thread_id] ?? 0,
      ev.thread_seq,
    );
  }
  const watermarkEntries = Object.entries(effectiveWatermarks);
  const maxWatermarkSeq = watermarkEntries.reduce(
    (acc, [, seq]) => Math.max(acc, seq),
    state.watermark_seq,
  );

  const handleAuthenticate = () => {
    bridge.run((h) => h.authenticateFromPlugin);
    controlPlane.refresh();
  };

  const handleConnect = () => {
    bridge.run((h) => h.connect);
    controlPlane.refresh();
  };

  const handleSendComposer = (e?: FormEvent) => {
    e?.preventDefault();
    if (!composerText.trim()) return;
    bridge.submitText(composerText);
    setComposerText("");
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
    : activeKernelSection
      ? activeKernelSection.label
      : activeRoute === "/agents"
        ? "Agents"
        : "Sessions";

  const themeOptions: ReadonlyArray<{ id: Theme; label: string; Icon: typeof SunIcon }> = [
    { id: "light", label: "Light", Icon: SunIcon },
    { id: "dark", label: "Dark", Icon: MoonIcon },
    { id: "system", label: "System", Icon: MonitorIcon },
  ];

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
                { route: "/memory", label: "Memory Stores", Icon: MemoryIcon },
                { route: "/vaults", label: "Credential Vaults", Icon: VaultIcon },
                { route: "/skills", label: "Skills (Options)", Icon: SkillsIcon },
              ].map(({ route, label, Icon }) => (
                <button
                  key={route}
                  type="button"
                  onClick={() => setActiveRoute(route)}
                  className="console-sidebar-row"
                  data-active={activeRoute === route || undefined}
                >
                  <Icon className="size-4" />
                  <span className="console-sidebar-row-label">{label}</span>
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
                <ChevronRightIcon className="size-3.5 text-fg-subtle" />
                <span className="font-medium text-fg">{routeTitle}</span>
                {activeRoute === "/sessions" && (
                  <>
                    <ChevronRightIcon className="size-3.5 text-fg-subtle" />
                    <span className="truncate font-mono text-fg-muted">{snapshot.sessionId}</span>
                  </>
                )}
              </nav>
              <span className="hidden sm:inline-flex">
                <Badge label="ILVM + Effect-TS" />
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <StatusPill
                status={streamStatusTone(state.stream)}
                label={`Stream · ${state.stream}`}
              />
              {authPlugin.renderBadge(handleAuthenticate, state.auth)}
            </div>
          </header>

          <main className="console-route-main">
            {activeBond ? (
              activeBond.renderPage()
            ) : activeKernelSection ? (
              <div className="console-detail-layout">
                <div className="console-detail-stack max-w-5xl">
                  <div className="console-detail-title-block">
                    <h1>{activeKernelSection.title}</h1>
                    <p>{activeKernelSection.subtitle}</p>
                  </div>

                  <div className="console-kpi-row">
                    {activeKernelSection.kpis.map(([label, value, hint]) => (
                      <div key={label} className="console-kpi-card">
                        <div className="text-xs font-medium text-fg-subtle">{label}</div>
                        <div className="mt-1 font-display text-2xl font-semibold text-fg">
                          {value}
                        </div>
                        <div className="mt-1 truncate font-mono text-[11px] text-fg-muted">
                          {hint}
                        </div>
                      </div>
                    ))}
                  </div>

                  <section className="console-property-group">
                    <h2 className="console-property-group-title">
                      Formal Architecture Invariants
                    </h2>
                    <dl className="console-property-list">
                      {activeKernelSection.invariants.map(([key, detail]) => (
                        <div key={key} className="console-property-row">
                          <dt className="font-mono text-xs">{key}</dt>
                          <dd>{detail}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                </div>
              </div>
            ) : activeRoute === "/agents" ? (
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
            ) : (
              <div className="console-detail-layout console-detail-layout--rail">
                <div className="console-detail-body console-detail-stack">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="console-detail-title-block">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <h1>{snapshot.sessionId}</h1>
                        <StatusPill
                          status={streamStatusTone(state.stream)}
                          label={state.stream}
                        />
                        <StatusPill
                          status={submitStatusTone(state.submit)}
                          label={`Submit · ${state.submit}`}
                        />
                      </div>
                      <p>
                        Append-only gap-free EventLog cursor{" "}
                        <span className="font-mono">(thread_id, thread_seq)</span> driven by
                        ILVM-verified Effect-TS session state machine.
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {state.stream !== "Live" ? (
                        <button
                          type="button"
                          onClick={handleConnect}
                          className="console-pill-btn console-pill-btn--brand"
                        >
                          <RadioIcon className="size-3.5" />
                          Connect SSE
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => bridge.syncLiveEvents()}
                          className="console-pill-btn"
                        >
                          <RefreshIcon className="size-3.5" />
                          Sync Events
                        </button>
                      )}
                      {state.submit === "UnknownOutcome" && (
                        <button
                          type="button"
                          onClick={() => bridge.run((h) => h.reconcileAmbiguousSubmit)}
                          className="console-pill-btn console-pill-btn--warning"
                        >
                          Reconcile Snapshot
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => bridge.run((h) => h.dropStream)}
                        className="console-pill-btn"
                      >
                        Drop Stream
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCreateSession()}
                        className="console-pill-btn"
                      >
                        <PlusIcon className="size-3.5" />
                        New Session
                      </button>
                    </div>
                  </div>

                  {/* Session switcher & view toggle bar */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-y border-border/70 py-2.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      {(cpState.sessions.length > 0
                        ? cpState.sessions.map((s) => s.session_id)
                        : [activeSessionId]
                      ).map((sid) => (
                        <button
                          key={sid}
                          type="button"
                          onClick={() => setActiveSessionId(sid)}
                          className={`console-pill-btn font-mono text-xs ${
                            sid === activeSessionId ? "console-pill-btn--active" : ""
                          }`}
                        >
                          {sid}
                        </button>
                      ))}
                      {watermarkEntries.map(([tid, seq]) => (
                        <Badge key={tid} label={`${tid}:${seq}`} title="Per-thread watermark" />
                      ))}
                    </div>

                    <div className="flex items-center gap-1 rounded-lg border border-border bg-bg-surface p-0.5">
                      <button
                        type="button"
                        onClick={() => setTimelineMode("transcript")}
                        className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                          timelineMode === "transcript"
                            ? "bg-bg text-fg shadow-xs"
                            : "text-fg-muted hover:text-fg"
                        }`}
                      >
                        Transcript
                      </button>
                      <button
                        type="button"
                        onClick={() => setTimelineMode("eventlog")}
                        className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                          timelineMode === "eventlog"
                            ? "bg-bg text-fg shadow-xs"
                            : "text-fg-muted hover:text-fg"
                        }`}
                      >
                        EventLog ({events.length})
                      </button>
                    </div>
                  </div>

                  {/* Timeline Surface */}
                  {events.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border bg-bg-surface/40 px-6 py-10 text-center">
                      <p className="font-display text-base font-semibold text-fg">
                        No events synced yet
                      </p>
                      <p className="mt-1 text-xs text-fg-muted">
                        Authenticate with your AuthPlugin and click{" "}
                        <span className="font-medium text-fg">Connect SSE</span> to stream the
                        authoritative EventLog.
                      </p>
                    </div>
                  ) : timelineMode === "transcript" ? (
                    <div className="space-y-3">
                      {events.map((ev) => (
                        <EventTranscriptItem key={ev.event_id} event={ev} />
                      ))}
                    </div>
                  ) : (
                    <div className="console-data-table-wrap">
                      <table className="console-data-table">
                        <thead className="console-data-head">
                          <tr>
                            <th className="w-[14%]">Cursor</th>
                            <th className="w-[26%]">Event Type</th>
                            <th className="w-[46%]">Payload</th>
                            <th className="w-[14%] text-right">Time</th>
                          </tr>
                        </thead>
                        <tbody>
                          {events.map((ev) => (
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
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {/* v1-style Managed Session Composer */}
                  <form onSubmit={handleSendComposer} className="session-composer-card space-y-2.5">
                    <textarea
                      rows={2}
                      value={composerText}
                      onChange={(e) => setComposerText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          handleSendComposer();
                        }
                      }}
                      placeholder="Send a user.message event to this session (Enter to submit)..."
                      className="w-full resize-none bg-transparent px-1 text-sm leading-relaxed text-fg placeholder:text-fg-subtle focus:outline-none"
                    />
                    <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
                      <div className="flex items-center gap-2 font-mono text-[11px] text-fg-subtle">
                        <span>thread: main</span>
                        <span>·</span>
                        <span>watermark: {maxWatermarkSeq}</span>
                      </div>
                      <button
                        type="submit"
                        disabled={!composerText.trim() || state.stream !== "Live"}
                        className="console-pill-btn console-pill-btn--brand"
                      >
                        <SendIcon className="size-3.5" />
                        Send Event
                      </button>
                    </div>
                  </form>
                </div>

                {/* Right Inspector Rail */}
                <aside className="console-detail-rail" aria-label="Session inspector">
                  <section className="console-property-group">
                    <h2 className="console-property-group-title">FSM &amp; POMDP Telemetry</h2>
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
                        <dt>Watermark</dt>
                        <dd className="font-mono text-xs">
                          {watermarkEntries.length > 0
                            ? watermarkEntries.map(([t, s]) => `${t}:${s}`).join(", ")
                            : `main:${maxWatermarkSeq}`}
                        </dd>
                      </div>
                      <div className="console-property-row">
                        <dt>Events</dt>
                        <dd className="font-mono text-xs">{events.length}</dd>
                      </div>
                    </dl>
                  </section>

                  {bondPlugins.map((plugin) => (
                    <div key={plugin.descriptor.id}>
                      {plugin.renderSessionPanel(snapshot.sessionId)}
                    </div>
                  ))}
                </aside>
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
