import { Effect, type Layer } from "effect";
import {
  type AgentRecordView,
  type BondRecordView,
  type ConsoleApiClient,
  type CreateAgentInput,
  type CreateSessionInput,
  type SessionRecordView,
  makeConsoleApiClient,
} from "./api-client.ts";
import type { SyncPhase } from "./generated/console_resource_sync_v1.ts";
import type { AuthPlugin } from "./plugins/auth.ts";
import { createResourceSyncDriver } from "./resource-sync-driver.ts";

export interface ControlPlaneState {
  readonly agents: ReadonlyArray<AgentRecordView>;
  readonly sessions: ReadonlyArray<SessionRecordView>;
  readonly bonds: ReadonlyArray<BondRecordView>;
  readonly syncPhase: SyncPhase;
  readonly syncEpoch: number;
  readonly ambiguousMutation: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly loadedOnce: boolean;
}

export interface ControlPlaneStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getState: () => ControlPlaneState;
  readonly refresh: () => Promise<boolean>;
  readonly reconcile: () => Promise<boolean>;
  readonly purge: () => void;
  readonly createAgent: (input: CreateAgentInput) => Promise<AgentRecordView | null>;
  readonly createSession: (input: CreateSessionInput) => Promise<SessionRecordView | null>;
}

export interface ControlPlaneStoreConfig {
  readonly authLayer: Layer.Layer<AuthPlugin>;
  readonly apiBaseUrl?: string;
  readonly client?: ConsoleApiClient;
  readonly fetchImpl?: typeof fetch;
  readonly autoRefresh?: boolean;
}

export const DEMO_AGENTS: ReadonlyArray<AgentRecordView> = [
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

export const DEMO_SESSIONS: ReadonlyArray<SessionRecordView> = [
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

/**
 * Headless Effect-TS Control Plane store (`agents`, `sessions`, `bonds`), strictly separated
 * from React UI and driven by ILVM's `console_resource_sync_v1_effect` (`INV-S22`, `INV-L21`).
 */
export function createControlPlaneStore(config: ControlPlaneStoreConfig): ControlPlaneStore {
  const client: ConsoleApiClient | null =
    config.client ??
    (config.apiBaseUrl
      ? makeConsoleApiClient({ baseUrl: config.apiBaseUrl, fetchImpl: config.fetchImpl })
      : null);

  const sync = createResourceSyncDriver({ initiallyReady: !client });

  let agents: ReadonlyArray<AgentRecordView> = client ? [] : DEMO_AGENTS;
  let sessions: ReadonlyArray<SessionRecordView> = client ? [] : DEMO_SESSIONS;
  let bonds: ReadonlyArray<BondRecordView> = [];

  const listeners = new Set<() => void>();
  const buildState = (): ControlPlaneState => {
    const snap = sync.getSnapshot();
    return {
      agents,
      sessions,
      bonds,
      syncPhase: snap.phase,
      syncEpoch: snap.runtimeEpoch,
      ambiguousMutation: snap.ambiguousMutation,
      busy: snap.busy,
      error: snap.error,
      loadedOnce: snap.loadedOnce,
    };
  };
  let current: ControlPlaneState = buildState();

  const emit = () => {
    current = buildState();
    for (const l of listeners) l();
  };
  sync.subscribe(emit);

  const fetchAllEffect = (): Effect.Effect<void, unknown, AuthPlugin> => {
    if (!client) return Effect.void;
    return Effect.all({
      agents: client.listAgents,
      sessions: client.listSessions,
      bonds: client.listBonds,
    }).pipe(
      Effect.map((res) => {
        agents = res.agents;
        sessions = res.sessions;
        bonds = res.bonds;
      }),
    );
  };

  const refresh = async (): Promise<boolean> => {
    if (!client) return true;
    const ok = await sync.runFetch(fetchAllEffect, config.authLayer);
    emit();
    return ok;
  };

  const reconcile = async (): Promise<boolean> => {
    if (!client) return true;
    const ok = await sync.reconcile(fetchAllEffect, config.authLayer);
    emit();
    return ok;
  };

  const purge = () => {
    if (client) {
      agents = [];
      sessions = [];
      bonds = [];
    }
    sync.purgeOnSignOut();
    emit();
  };

  if (client && config.autoRefresh !== false) {
    queueMicrotask(() => {
      void refresh();
    });
  }

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState: () => current,
    refresh,
    reconcile,
    purge,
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
        agents = [local, ...agents];
        emit();
        return local;
      }
      const res = await sync.runMutation(() => client.createAgent(input), config.authLayer);
      if (res.ok && res.value) {
        agents = [res.value, ...agents];
        emit();
        return res.value;
      }
      return null;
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
        sessions = [local, ...sessions];
        emit();
        return local;
      }
      const res = await sync.runMutation(() => client.createSession(input), config.authLayer);
      if (res.ok && res.value) {
        sessions = [res.value, ...sessions];
        emit();
        return res.value;
      }
      return null;
    },
  };
}
