import { Effect, type Layer } from "effect";
import {
  type AuthSessionIntrospectionView,
  type BondRecordView,
  type CompleteEnvironmentBuildInput,
  type CompleteWorkflowRunInput,
  type ConsoleApiClient,
  type CreateEnvironmentBuildInput,
  type CreateEnvironmentInput,
  type CreateFileInput,
  type CreateWorkflowRunInput,
  type CredentialSummaryView,
  type EnvPrepBackend,
  type EnvironmentBuildRecordView,
  type EnvironmentRecordView,
  type FileRecordView,
  type HarborEvalRunView,
  type ListWorkflowRunsQuery,
  type MemoryRecordView,
  type MemoryStoreRecordView,
  type MemoryVersionRecordView,
  type ModelRateCardView,
  type OffloadOutcomeView,
  type SkillRecordView,
  type SkillVersionRecordView,
  type UpsertCredentialInput,
  type UpsertSkillInput,
  type UsageSummaryResponse,
  type VaultRecordView,
  type WhiteBoxPricingResponseView,
  type WorkflowRunRecordView,
  type WorkspaceQuotaPolicyView,
  type WorkspaceQuotaResponseView,
  makeConsoleApiClient,
  parseHarborEvalRuns,
} from "./api-client.ts";
import type { SyncPhase } from "./generated/console_resource_sync_v1.ts";
import type { AuthPlugin } from "./plugins/auth.ts";
import { createResourceSyncDriver } from "./resource-sync-driver.ts";

export interface KernelResourcesState {
  readonly vaults: ReadonlyArray<VaultRecordView>;
  readonly credentialsByVault: Readonly<Record<string, ReadonlyArray<CredentialSummaryView>>>;
  readonly memoryStores: ReadonlyArray<MemoryStoreRecordView>;
  readonly memoriesByStore: Readonly<Record<string, ReadonlyArray<MemoryRecordView>>>;
  readonly memoryVersionsById: Readonly<Record<string, ReadonlyArray<MemoryVersionRecordView>>>;
  readonly skills: ReadonlyArray<SkillRecordView>;
  readonly skillVersionsById: Readonly<Record<string, ReadonlyArray<SkillVersionRecordView>>>;
  readonly files: ReadonlyArray<FileRecordView>;
  readonly fileContentsById: Readonly<Record<string, string | null>>;
  readonly usage: UsageSummaryResponse;
  readonly usageSessionFilter: string;
  readonly environments: ReadonlyArray<EnvironmentRecordView>;
  readonly environmentBuilds: ReadonlyArray<EnvironmentBuildRecordView>;
  readonly buildDockerfilesById: Readonly<Record<string, string>>;
  readonly quota: WorkspaceQuotaResponseView | null;
  readonly pricing: WhiteBoxPricingResponseView | null;
  readonly workflowRuns: ReadonlyArray<WorkflowRunRecordView>;
  readonly bonds: ReadonlyArray<BondRecordView>;
  readonly harborEvalRuns: ReadonlyArray<HarborEvalRunView>;
  readonly authDiagnostics: AuthSessionIntrospectionView | null;
  readonly syncPhase: SyncPhase;
  readonly syncEpoch: number;
  readonly ambiguousMutation: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly notice: string | null;
  readonly loadedOnce: boolean;
}

export interface KernelResourcesStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getState: () => KernelResourcesState;
  readonly clearNotice: () => void;
  readonly refreshAll: () => Promise<void>;
  readonly reconcile: () => Promise<boolean>;
  readonly purge: () => void;
  readonly createVault: (input: { readonly vault_id?: string; readonly name: string }) => Promise<VaultRecordView | null>;
  readonly loadCredentials: (vaultId: string) => Promise<void>;
  readonly upsertCredential: (
    vaultId: string,
    input: UpsertCredentialInput,
  ) => Promise<CredentialSummaryView | null>;
  readonly deleteCredential: (vaultId: string, credentialId: string) => Promise<boolean>;
  readonly createMemoryStore: (input: {
    readonly store_id?: string;
    readonly name: string;
    readonly description?: string;
  }) => Promise<MemoryStoreRecordView | null>;
  readonly loadMemories: (storeId: string) => Promise<void>;
  readonly writeMemory: (
    storeId: string,
    input: { readonly path: string; readonly content: string; readonly expected_version?: number },
  ) => Promise<MemoryRecordView | null>;
  readonly loadMemoryVersions: (storeId: string, memoryId: string) => Promise<void>;
  readonly redactMemoryVersion: (
    storeId: string,
    memoryId: string,
    versionId: string,
  ) => Promise<MemoryVersionRecordView | null>;
  readonly upsertSkill: (input: UpsertSkillInput) => Promise<SkillRecordView | null>;
  readonly loadSkillVersions: (skillId: string) => Promise<void>;
  readonly createFile: (input: CreateFileInput) => Promise<FileRecordView | null>;
  readonly loadFileContent: (fileId: string) => Promise<string | null>;
  readonly refreshUsage: (sessionId?: string) => Promise<void>;
  readonly compactSession: (
    sessionId: string,
    opts?: { readonly thread_id?: string; readonly reason?: string },
  ) => Promise<boolean>;
  readonly offloadThread: (
    sessionId: string,
    opts?: { readonly thread_id?: string; readonly mode?: "active" | "freeze" },
  ) => Promise<OffloadOutcomeView | null>;
  readonly refreshEnvironments: (includeArchived?: boolean) => Promise<void>;
  readonly createEnvironment: (input: CreateEnvironmentInput) => Promise<EnvironmentRecordView | null>;
  readonly archiveEnvironment: (envId: string) => Promise<EnvironmentRecordView | null>;
  readonly deleteEnvironment: (envId: string) => Promise<boolean>;
  readonly refreshEnvironmentBuilds: (opts?: {
    readonly environment_id?: string;
    readonly status?: string;
    readonly include_archived?: boolean;
  }) => Promise<void>;
  readonly createEnvironmentBuild: (
    input: CreateEnvironmentBuildInput,
  ) => Promise<EnvironmentBuildRecordView | null>;
  readonly completeEnvironmentBuild: (
    buildId: string,
    input: CompleteEnvironmentBuildInput,
  ) => Promise<EnvironmentBuildRecordView | null>;
  readonly materializeEnvironmentBuild: (
    buildId: string,
  ) => Promise<EnvironmentBuildRecordView | null>;
  readonly invalidateEnvironmentBuild: (
    buildId: string,
  ) => Promise<EnvironmentBuildRecordView | null>;
  readonly loadBuildDockerfile: (buildId: string) => Promise<string | null>;
  readonly deleteEnvironmentBuild: (buildId: string) => Promise<boolean>;
  readonly refreshGovernance: () => Promise<void>;
  readonly saveWorkspaceQuota: (
    policy: WorkspaceQuotaPolicyView,
  ) => Promise<WorkspaceQuotaResponseView | null>;
  readonly saveWhiteBoxPricing: (
    overrides: Readonly<Record<string, ModelRateCardView>>,
  ) => Promise<WhiteBoxPricingResponseView | null>;
  readonly refreshWorkflowRuns: (query?: ListWorkflowRunsQuery) => Promise<void>;
  readonly createWorkflowRun: (
    input: CreateWorkflowRunInput,
  ) => Promise<WorkflowRunRecordView | null>;
  readonly completeWorkflowRun: (
    runId: string,
    input: CompleteWorkflowRunInput,
  ) => Promise<WorkflowRunRecordView | null>;
  readonly cancelWorkflowRun: (runId: string) => Promise<WorkflowRunRecordView | null>;
  readonly ackWorkflowRun: (runId: string) => Promise<WorkflowRunRecordView | null>;
  readonly deleteWorkflowRun: (runId: string) => Promise<boolean>;
  readonly refreshHarborEvals: () => Promise<void>;
}

export interface KernelResourcesStoreConfig {
  readonly authLayer: Layer.Layer<AuthPlugin>;
  readonly apiBaseUrl?: string;
  readonly client?: ConsoleApiClient;
  readonly fetchImpl?: typeof fetch;
}

const EMPTY_USAGE: UsageSummaryResponse = {
  data: [],
  totals: { events_count: 0, input_tokens: 0, output_tokens: 0, cost_picodollars: 0 },
};

function formatError(err: unknown): string {
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  return String(err);
}

/**
 * Formats integer fixed-point picodollars (1 USD = 1e12 picodollars) into human-readable USD
 * without floating-point accumulation errors.
 */
export function formatPicodollarsUsd(picodollars: number): string {
  if (!Number.isFinite(picodollars) || picodollars <= 0) return "$0.000000";
  const usd = picodollars / 1_000_000_000_000;
  if (usd >= 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(6)}`;
}

/**
 * React-free Effect-TS headless store for all OpenMA v2 Pure Kernel management resources:
 * Credential Vaults, Memory Stores & Audit Versions, Skills, Files, and Fixed-Point Usage.
 */
export function createKernelResourcesStore(
  config: KernelResourcesStoreConfig,
): KernelResourcesStore {
  const client: ConsoleApiClient | null =
    config.client ??
    (config.apiBaseUrl
      ? makeConsoleApiClient({ baseUrl: config.apiBaseUrl, fetchImpl: config.fetchImpl })
      : null);

  const sync = createResourceSyncDriver({ initiallyReady: !client });
  const initialSync = sync.getSnapshot();

  const makeEmptyData = (): Omit<
    KernelResourcesState,
    "syncPhase" | "syncEpoch" | "ambiguousMutation" | "busy" | "error" | "notice" | "loadedOnce"
  > => ({
    vaults: [],
    credentialsByVault: {},
    memoryStores: [],
    memoriesByStore: {},
    memoryVersionsById: {},
    skills: [],
    skillVersionsById: {},
    files: [],
    fileContentsById: {},
    usage: EMPTY_USAGE,
    usageSessionFilter: "",
    environments: [],
    environmentBuilds: [],
    buildDockerfilesById: {},
    quota: null,
    pricing: null,
    workflowRuns: [],
    bonds: [],
    harborEvalRuns: [],
    authDiagnostics: null,
  });

  let state: KernelResourcesState = {
    ...makeEmptyData(),
    syncPhase: initialSync.phase,
    syncEpoch: initialSync.runtimeEpoch,
    ambiguousMutation: initialSync.ambiguousMutation,
    busy: initialSync.busy,
    error: initialSync.error,
    notice: null,
    loadedOnce: initialSync.loadedOnce,
  };

  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const syncMeta = () => {
    const snap = sync.getSnapshot();
    return {
      syncPhase: snap.phase,
      syncEpoch: snap.runtimeEpoch,
      ambiguousMutation: snap.ambiguousMutation,
      busy: snap.busy,
      loadedOnce: snap.loadedOnce,
    };
  };
  const patch = (next: Partial<KernelResourcesState>) => {
    const snap = sync.getSnapshot();
    state = {
      ...state,
      ...next,
      ...syncMeta(),
      error: next.error !== undefined ? next.error : snap.error,
    };
    notify();
  };

  sync.subscribe(() => {
    const snap = sync.getSnapshot();
    state = {
      ...state,
      ...syncMeta(),
      error: snap.error,
    };
    notify();
  });

  const runApi = async <T>(
    eff: Effect.Effect<T, unknown, AuthPlugin>,
    mode: "read" | "mutate" = "mutate",
  ): Promise<T> => {
    if (mode === "read") {
      let captured!: T;
      let hasCaptured = false;
      const ok = await sync.runFetch(
        () =>
          eff.pipe(
            Effect.map((val) => {
              captured = val;
              hasCaptured = true;
            }),
          ),
        config.authLayer,
      );
      if (!ok || !hasCaptured) {
        throw new Error(sync.getSnapshot().error ?? "Resource fetch failed");
      }
      return captured;
    }
    const res = await sync.runMutation(() => eff, config.authLayer);
    if (!res.ok) {
      throw new Error(sync.getSnapshot().error ?? "Resource mutation failed");
    }
    return res.value as T;
  };

  const fetchAllEffect = (): Effect.Effect<void, unknown, AuthPlugin> => {
    if (!client) return Effect.void;
    return Effect.all({
      vaults: client.listVaults.pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<VaultRecordView>),
      ),
      memoryStores: client.listMemoryStores.pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<MemoryStoreRecordView>),
      ),
      skills: client.listSkills.pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<SkillRecordView>),
      ),
      files: client.listFiles.pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<FileRecordView>),
      ),
      usage: client
        .getUsage(state.usageSessionFilter || undefined)
        .pipe(Effect.orElseSucceed(() => EMPTY_USAGE)),
      environments: client
        .listEnvironments(true)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EnvironmentRecordView>)),
      environmentBuilds: client
        .listEnvironmentBuilds({ include_archived: true })
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EnvironmentBuildRecordView>)),
      quota: client.getWorkspaceQuota.pipe(
        Effect.orElseSucceed(() => null as WorkspaceQuotaResponseView | null),
      ),
      pricing: client.getWhiteBoxPricing.pipe(
        Effect.orElseSucceed(() => null as WhiteBoxPricingResponseView | null),
      ),
      workflowRuns: client
        .listWorkflowRuns()
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<WorkflowRunRecordView>)),
      bonds: client.listBonds.pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<BondRecordView>),
      ),
      authDiagnostics: client.getAuthSession.pipe(
        Effect.orElseSucceed(() => null as AuthSessionIntrospectionView | null),
      ),
    }).pipe(
      Effect.map((results) => {
        patch({
          vaults: results.vaults,
          memoryStores: results.memoryStores,
          skills: results.skills,
          files: results.files,
          usage: results.usage,
          environments: results.environments,
          environmentBuilds: results.environmentBuilds,
          quota: results.quota,
          pricing: results.pricing,
          workflowRuns: results.workflowRuns,
          bonds: results.bonds,
          harborEvalRuns: parseHarborEvalRuns(results.bonds),
          authDiagnostics: results.authDiagnostics,
        });
      }),
    );
  };

  const refreshAll = async (): Promise<void> => {
    if (!client) return;
    await sync.runFetch(fetchAllEffect, config.authLayer);
  };

  const reconcile = async (): Promise<boolean> => {
    if (!client) return true;
    return sync.reconcile(fetchAllEffect, config.authLayer);
  };

  const purge = (): void => {
    sync.purgeOnSignOut();
    patch({
      ...makeEmptyData(),
      notice: null,
      error: null,
    });
  };

  const createVault: KernelResourcesStore["createVault"] = async (input) => {
    const now = Date.now();
    if (!client) {
      const local: VaultRecordView = {
        workspace_id: "default",
        vault_id: input.vault_id ?? `vlt_local_${now}`,
        name: input.name,
        created_at_ms: now,
        updated_at_ms: now,
      };
      patch({
        vaults: [local, ...state.vaults],
        notice: `Created local vault ${local.vault_id}`,
        error: null,
      });
      return local;
    }
    patch({ busy: true, error: null });
    try {
      const created = await runApi(client.createVault(input));
      patch({
        vaults: [created, ...state.vaults.filter((v) => v.vault_id !== created.vault_id)],
        busy: false,
        notice: `Created vault ${created.name} (${created.vault_id})`,
      });
      return created;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const loadCredentials = async (vaultId: string): Promise<void> => {
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const items = await runApi(client.listCredentials(vaultId), "read");
      patch({
        credentialsByVault: { ...state.credentialsByVault, [vaultId]: items },
        busy: false,
      });
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
    }
  };

  const upsertCredential: KernelResourcesStore["upsertCredential"] = async (vaultId, input) => {
    const now = Date.now();
    if (!client) {
      const local: CredentialSummaryView = {
        workspace_id: "default",
        vault_id: vaultId,
        credential_id: input.credential_id ?? `cred_local_${now}`,
        kind: input.kind,
        display_name: input.display_name,
        created_at_ms: now,
        updated_at_ms: now,
      };
      const prev = state.credentialsByVault[vaultId] ?? [];
      patch({
        credentialsByVault: {
          ...state.credentialsByVault,
          [vaultId]: [local, ...prev.filter((c) => c.credential_id !== local.credential_id)],
        },
        notice: `Sealed credential ${local.display_name} (${local.credential_id})`,
        error: null,
      });
      return local;
    }
    patch({ busy: true, error: null });
    try {
      const saved = await runApi(client.upsertCredential(vaultId, input));
      const prev = state.credentialsByVault[vaultId] ?? [];
      patch({
        credentialsByVault: {
          ...state.credentialsByVault,
          [vaultId]: [saved, ...prev.filter((c) => c.credential_id !== saved.credential_id)],
        },
        busy: false,
        notice: `Sealed credential ${saved.display_name} (${saved.credential_id})`,
      });
      return saved;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const deleteCredential = async (vaultId: string, credentialId: string): Promise<boolean> => {
    if (!client) {
      const prev = state.credentialsByVault[vaultId] ?? [];
      patch({
        credentialsByVault: {
          ...state.credentialsByVault,
          [vaultId]: prev.filter((c) => c.credential_id !== credentialId),
        },
        notice: `Revoked credential ${credentialId}`,
        error: null,
      });
      return true;
    }
    patch({ busy: true, error: null });
    try {
      const res = await runApi(client.deleteCredential(vaultId, credentialId));
      const prev = state.credentialsByVault[vaultId] ?? [];
      patch({
        credentialsByVault: {
          ...state.credentialsByVault,
          [vaultId]: prev.filter((c) => c.credential_id !== credentialId),
        },
        busy: false,
        notice: `Revoked ${credentialId} (invalidated ${res.mcp_servers_invalidated} MCP server(s))`,
      });
      return res.deleted;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return false;
    }
  };

  const createMemoryStore: KernelResourcesStore["createMemoryStore"] = async (input) => {
    const now = Date.now();
    if (!client) {
      const local: MemoryStoreRecordView = {
        workspace_id: "default",
        store_id: input.store_id ?? `ms_local_${now}`,
        name: input.name,
        description: input.description ?? null,
        created_at_ms: now,
        updated_at_ms: now,
      };
      patch({
        memoryStores: [local, ...state.memoryStores],
        notice: `Created memory store ${local.name}`,
        error: null,
      });
      return local;
    }
    patch({ busy: true, error: null });
    try {
      const created = await runApi(client.createMemoryStore(input));
      patch({
        memoryStores: [created, ...state.memoryStores.filter((m) => m.store_id !== created.store_id)],
        busy: false,
        notice: `Created memory store ${created.name} (${created.store_id})`,
      });
      return created;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const loadMemories = async (storeId: string): Promise<void> => {
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const items = await runApi(client.listMemories(storeId), "read");
      patch({
        memoriesByStore: { ...state.memoriesByStore, [storeId]: items },
        busy: false,
      });
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
    }
  };

  const writeMemory: KernelResourcesStore["writeMemory"] = async (storeId, input) => {
    const now = Date.now();
    if (!client) {
      const prev = state.memoriesByStore[storeId] ?? [];
      const existing = prev.find((m) => m.path === input.path);
      const nextVer = (existing?.version ?? 0) + 1;
      const memId = existing?.memory_id ?? `mem_local_${now}`;
      const mem: MemoryRecordView = {
        workspace_id: "default",
        store_id: storeId,
        memory_id: memId,
        path: input.path,
        content_sha256: `local_${now}`,
        size_bytes: input.content.length,
        version: nextVer,
        updated_at_ms: now,
      };
      const ver: MemoryVersionRecordView = {
        workspace_id: "default",
        store_id: storeId,
        memory_id: memId,
        version_id: `mver_local_${now}`,
        version: nextVer,
        content_sha256: mem.content_sha256,
        inline_content: input.content,
        redacted_at_ms: null,
        created_at_ms: now,
      };
      const prevVers = state.memoryVersionsById[memId] ?? [];
      patch({
        memoriesByStore: {
          ...state.memoriesByStore,
          [storeId]: [mem, ...prev.filter((m) => m.memory_id !== memId)],
        },
        memoryVersionsById: {
          ...state.memoryVersionsById,
          [memId]: [ver, ...prevVers],
        },
        notice: `Wrote ${mem.path} v${mem.version}`,
        error: null,
      });
      return mem;
    }
    patch({ busy: true, error: null });
    try {
      const { memory, version } = await runApi(client.writeMemory(storeId, input));
      const prev = state.memoriesByStore[storeId] ?? [];
      const prevVers = state.memoryVersionsById[memory.memory_id] ?? [];
      patch({
        memoriesByStore: {
          ...state.memoriesByStore,
          [storeId]: [memory, ...prev.filter((m) => m.memory_id !== memory.memory_id)],
        },
        memoryVersionsById: {
          ...state.memoryVersionsById,
          [memory.memory_id]: [
            version,
            ...prevVers.filter((v) => v.version_id !== version.version_id),
          ],
        },
        busy: false,
        notice: `Committed ${memory.path} v${memory.version}`,
      });
      return memory;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const loadMemoryVersions = async (storeId: string, memoryId: string): Promise<void> => {
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const items = await runApi(client.listMemoryVersions(storeId, memoryId), "read");
      patch({
        memoryVersionsById: { ...state.memoryVersionsById, [memoryId]: items },
        busy: false,
      });
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
    }
  };

  const redactMemoryVersion = async (
    storeId: string,
    memoryId: string,
    versionId: string,
  ): Promise<MemoryVersionRecordView | null> => {
    const now = Date.now();
    if (!client) {
      const prev = state.memoryVersionsById[memoryId] ?? [];
      let updated: MemoryVersionRecordView | null = null;
      const next = prev.map((v) => {
        if (v.version_id !== versionId) return v;
        updated = { ...v, inline_content: null, content_sha256: null, redacted_at_ms: now };
        return updated;
      });
      patch({
        memoryVersionsById: { ...state.memoryVersionsById, [memoryId]: next },
        notice: `Redacted version ${versionId}`,
        error: null,
      });
      return updated;
    }
    patch({ busy: true, error: null });
    try {
      const redacted = await runApi(client.redactMemoryVersion(storeId, versionId));
      const prev = state.memoryVersionsById[memoryId] ?? [];
      patch({
        memoryVersionsById: {
          ...state.memoryVersionsById,
          [memoryId]: prev.map((v) => (v.version_id === versionId ? redacted : v)),
        },
        busy: false,
        notice: `Redacted version ${versionId} (INV-SEC3 tombstone committed)`,
      });
      return redacted;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const upsertSkill: KernelResourcesStore["upsertSkill"] = async (input) => {
    const now = Date.now();
    if (!client) {
      const existing = input.skill_id
        ? state.skills.find((s) => s.skill_id === input.skill_id)
        : undefined;
      const id = existing?.skill_id ?? input.skill_id ?? `sk_local_${now}`;
      const nextVer = (existing?.latest_version ?? 0) + 1;
      const skill: SkillRecordView = {
        workspace_id: "default",
        skill_id: id,
        name: input.name,
        latest_version: nextVer,
        created_at_ms: existing?.created_at_ms ?? now,
        updated_at_ms: now,
      };
      const ver: SkillVersionRecordView = {
        workspace_id: "default",
        skill_id: id,
        version: nextVer,
        blob_key: `default/skills/local_${now}`,
        sha256: `local_${now}`,
        created_at_ms: now,
      };
      const prevVers = state.skillVersionsById[id] ?? [];
      patch({
        skills: [skill, ...state.skills.filter((s) => s.skill_id !== id)],
        skillVersionsById: { ...state.skillVersionsById, [id]: [ver, ...prevVers] },
        notice: `Published skill ${skill.name} v${skill.latest_version}`,
        error: null,
      });
      return skill;
    }
    patch({ busy: true, error: null });
    try {
      const { skill, version } = await runApi(client.upsertSkill(input));
      const prevVers = state.skillVersionsById[skill.skill_id] ?? [];
      patch({
        skills: [skill, ...state.skills.filter((s) => s.skill_id !== skill.skill_id)],
        skillVersionsById: {
          ...state.skillVersionsById,
          [skill.skill_id]: [version, ...prevVers.filter((v) => v.version !== version.version)],
        },
        busy: false,
        notice: `Published skill ${skill.name} v${version.version}`,
      });
      return skill;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const loadSkillVersions = async (skillId: string): Promise<void> => {
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const items = await runApi(client.listSkillVersions(skillId), "read");
      patch({
        skillVersionsById: { ...state.skillVersionsById, [skillId]: items },
        busy: false,
      });
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
    }
  };

  const createFile: KernelResourcesStore["createFile"] = async (input) => {
    const now = Date.now();
    if (!client) {
      const local: FileRecordView = {
        workspace_id: "default",
        file_id: input.file_id ?? `file_local_${now}`,
        filename: input.filename,
        mime_type: input.mime_type ?? "text/plain; charset=utf-8",
        size_bytes: input.content.length,
        blob_key: `default/files/local_${now}`,
        sha256: `local_${now}`,
        created_at_ms: now,
      };
      patch({
        files: [local, ...state.files],
        fileContentsById: { ...state.fileContentsById, [local.file_id]: input.content },
        notice: `Stored file ${local.filename} (${local.size_bytes} B)`,
        error: null,
      });
      return local;
    }
    patch({ busy: true, error: null });
    try {
      const created = await runApi(client.createFile(input));
      patch({
        files: [created, ...state.files.filter((f) => f.file_id !== created.file_id)],
        fileContentsById: { ...state.fileContentsById, [created.file_id]: input.content },
        busy: false,
        notice: `Uploaded ${created.filename} (${created.size_bytes} B)`,
      });
      return created;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const loadFileContent = async (fileId: string): Promise<string | null> => {
    if (!client) return state.fileContentsById[fileId] ?? null;
    patch({ busy: true, error: null });
    try {
      const res = await runApi(client.getFile(fileId, true), "read");
      patch({
        fileContentsById: { ...state.fileContentsById, [fileId]: res.content },
        busy: false,
      });
      return res.content;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const refreshUsage = async (sessionId?: string): Promise<void> => {
    const filter = sessionId !== undefined ? sessionId.trim() : state.usageSessionFilter;
    patch({ usageSessionFilter: filter });
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const usage = await runApi(client.getUsage(filter || undefined), "read");
      patch({ usage, busy: false });
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
    }
  };

  const compactSession: KernelResourcesStore["compactSession"] = async (sessionId, opts) => {
    if (!client) {
      patch({ notice: `Compaction requested for ${sessionId} (scripted mode)` });
      return true;
    }
    patch({ busy: true, error: null });
    try {
      await runApi(client.compactSession(sessionId, opts));
      patch({ busy: false, notice: `Compaction cutover queued/committed for ${sessionId}` });
      return true;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return false;
    }
  };

  const offloadThread: KernelResourcesStore["offloadThread"] = async (sessionId, opts) => {
    if (!client) {
      patch({ notice: `Cold offload (${opts?.mode ?? "active"}) simulated for ${sessionId}` });
      return { offloaded: false };
    }
    patch({ busy: true, error: null });
    try {
      const res = await runApi(client.offloadThread(sessionId, opts));
      patch({
        busy: false,
        notice: res.offloaded
          ? `Cold ${res.operation ?? opts?.mode ?? "active"} offload: archived ${res.archived_events ?? 0} event(s), GC'd ${res.gc_deleted_rows ?? 0} hot row(s)`
          : `Nothing eligible to offload on ${sessionId}/${opts?.thread_id ?? "main"}`,
      });
      return res;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const refreshEnvironments: KernelResourcesStore["refreshEnvironments"] = async (
    includeArchived = true,
  ) => {
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const environments = await runApi(client.listEnvironments(includeArchived), "read");
      patch({ environments, busy: false });
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
    }
  };

  const createEnvironment: KernelResourcesStore["createEnvironment"] = async (input) => {
    const now = Date.now();
    if (!client) {
      const local: EnvironmentRecordView = {
        id: input.environment_id ?? `env_local_${now}`,
        type: "environment",
        workspace_id: "default",
        name: input.name,
        description: input.description ?? null,
        config: input.config ?? { type: "cloud", networking: { type: "unrestricted" }, packages: {} },
        metadata: {},
        scope: null,
        prep_strategy: input.prep_strategy ?? "build_kit_first",
        status: "active",
        archived_at: null,
        created_at_ms: now,
        updated_at_ms: now,
        _oma: input._oma,
      };
      patch({
        environments: [local, ...state.environments],
        notice: `Created local environment ${local.name} (${local.id})`,
        error: null,
      });
      return local;
    }
    patch({ busy: true, error: null });
    try {
      const created = await runApi(client.createEnvironment(input));
      patch({
        environments: [created, ...state.environments.filter((e) => e.id !== created.id)],
        busy: false,
        notice: `Created environment ${created.name} (${created.id})`,
      });
      return created;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const archiveEnvironment: KernelResourcesStore["archiveEnvironment"] = async (envId) => {
    if (!client) {
      let updated: EnvironmentRecordView | null = null;
      const next = state.environments.map((e) => {
        if (e.id !== envId) return e;
        updated = { ...e, status: "archived", archived_at: new Date().toISOString() };
        return updated;
      });
      patch({ environments: next, notice: `Archived environment ${envId}`, error: null });
      return updated;
    }
    patch({ busy: true, error: null });
    try {
      const archived = await runApi(client.archiveEnvironment(envId));
      patch({
        environments: state.environments.map((e) => (e.id === envId ? archived : e)),
        busy: false,
        notice: `Archived environment ${archived.name}`,
      });
      return archived;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const deleteEnvironment: KernelResourcesStore["deleteEnvironment"] = async (envId) => {
    if (!client) {
      patch({
        environments: state.environments.filter((e) => e.id !== envId),
        notice: `Deleted environment ${envId}`,
        error: null,
      });
      return true;
    }
    patch({ busy: true, error: null });
    try {
      const res = await runApi(client.deleteEnvironment(envId));
      patch({
        environments: state.environments.filter((e) => e.id !== envId),
        busy: false,
        notice: `Deleted environment ${envId}`,
      });
      return res.deleted;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return false;
    }
  };

  const refreshEnvironmentBuilds: KernelResourcesStore["refreshEnvironmentBuilds"] = async (
    opts,
  ) => {
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const environmentBuilds = await runApi(
        client.listEnvironmentBuilds({ include_archived: true, ...opts }),
        "read",
      );
      patch({ environmentBuilds, busy: false });
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
    }
  };

  const createEnvironmentBuild: KernelResourcesStore["createEnvironmentBuild"] = async (input) => {
    const now = Date.now();
    if (!client) {
      const strat = input.strategy ?? "build_kit_first";
      const nativeAvail = input.sandbox_native_available ?? false;
      const bkAvail = input.buildkit_available ?? true;
      const backend: EnvPrepBackend =
        strat === "direct_live_setup"
          ? "direct_live"
          : (strat === "sandbox_native_first" && nativeAvail) ||
              (strat === "build_kit_first" && !bkAvail && nativeAvail)
            ? "sandbox_native"
            : (strat === "build_kit_first" && bkAvail) ||
                (strat === "sandbox_native_first" && !nativeAvail && bkAvail)
              ? "build_kit"
              : "snapshot";
      const baseKey = `local_base_${input.base_image ?? "openma-base"}`;
      const layers: Array<EnvironmentBuildRecordView["layers"][number]> = [
        {
          kind: "base_image",
          layer_key: baseKey,
          parent_layer_key: null,
          workspace_scope: null,
          requires_secret_scrub: false,
          descriptor: { base_image: input.base_image ?? "openma-base:latest" },
          buildkit_stage: `FROM ${input.base_image ?? "openma-base:latest"} AS l0_base`,
        },
      ];
      let parentKey = baseKey;
      for (const [idx, repo] of (input.github_repos ?? []).entries()) {
        const key = `local_repo_${idx}_${repo.resolved_commit_sha.slice(0, 8)}`;
        layers.push({
          kind: "github_repo_overlay",
          layer_key: key,
          parent_layer_key: parentKey,
          workspace_scope: repo.is_private !== false ? "default" : null,
          requires_secret_scrub: repo.is_private !== false,
          descriptor: {
            url: repo.url,
            resolved_commit_sha: repo.resolved_commit_sha,
            mount_path: repo.mount_path ?? "repo",
          },
          buildkit_stage: `FROM l${idx}_prev AS l${idx + 1}_repo`,
        });
        parentKey = key;
      }
      const existing = !input.force_rebuild
        ? state.environmentBuilds.find(
            (b) =>
              b.environment_id === input.environment_id &&
              b.top_layer_key === parentKey &&
              (b.status === "building" || b.status === "ready"),
          )
        : undefined;
      if (existing) {
        const hit: EnvironmentBuildRecordView = {
          ...existing,
          cache_hits: existing.cache_hits + 1,
          single_flight_deduped: true,
          updated_at_ms: now,
        };
        patch({
          environmentBuilds: state.environmentBuilds.map((b) => (b.id === hit.id ? hit : b)),
          notice: `Single-Flight cache hit on ${hit.id} (hits=${hit.cache_hits})`,
          error: null,
        });
        return hit;
      }
      const local: EnvironmentBuildRecordView = {
        id: input.build_id ?? `envb_local_${now}`,
        type: "environment_build",
        workspace_id: "default",
        environment_id: input.environment_id,
        parent_build_id: null,
        strategy: strat,
        backend,
        status: "building",
        top_layer_key: parentKey,
        parent_layer_key: layers.length > 1 ? layers[layers.length - 2]!.layer_key : null,
        skip_layer_cache: strat === "direct_live_setup",
        layers,
        github_repos: (input.github_repos ?? []).map((r) => ({
          url: r.url,
          resolved_commit_sha: r.resolved_commit_sha,
          requested_ref: r.requested_ref,
          mount_path: r.mount_path ?? "repo",
          is_private: r.is_private !== false,
        })),
        artifact_ref: null,
        secrets_scrubbed: false,
        build_epoch: 1,
        cache_hits: 0,
        error_message: null,
        metadata: input.metadata ?? {},
        created_at_ms: now,
        updated_at_ms: now,
        single_flight_deduped: false,
      };
      patch({
        environmentBuilds: [local, ...state.environmentBuilds],
        notice: `Created build ${local.id} (${local.backend}, ${local.layers.length} layer(s))`,
        error: null,
      });
      return local;
    }
    patch({ busy: true, error: null });
    try {
      const created = await runApi(client.createEnvironmentBuild(input));
      patch({
        environmentBuilds: [
          created,
          ...state.environmentBuilds.filter((b) => b.id !== created.id),
        ],
        busy: false,
        notice: created.single_flight_deduped
          ? `Single-Flight dedup hit: reused ${created.id} (cache_hits=${created.cache_hits})`
          : `Queued ${created.backend} build ${created.id} (${created.layers.length} layers)`,
      });
      return created;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const completeEnvironmentBuild: KernelResourcesStore["completeEnvironmentBuild"] = async (
    buildId,
    input,
  ) => {
    const now = Date.now();
    if (!client) {
      let updated: EnvironmentBuildRecordView | null = null;
      const next = state.environmentBuilds.map((b) => {
        if (b.id !== buildId) return b;
        updated = {
          ...b,
          status: input.status ?? (input.error_message ? "failed" : "ready"),
          artifact_ref: input.artifact_ref ?? b.artifact_ref ?? `oci://local/${b.top_layer_key}`,
          secrets_scrubbed: input.secrets_scrubbed ?? true,
          error_message: input.error_message ?? null,
          updated_at_ms: now,
          completed_at_ms: now,
        };
        return updated;
      });
      patch({ environmentBuilds: next, notice: `Completed build ${buildId}`, error: null });
      return updated;
    }
    patch({ busy: true, error: null });
    try {
      const updated = await runApi(client.completeEnvironmentBuild(buildId, input));
      patch({
        environmentBuilds: state.environmentBuilds.map((b) => (b.id === buildId ? updated : b)),
        busy: false,
        notice: `Build ${updated.id} transitioned to ${updated.status}`,
      });
      return updated;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const materializeEnvironmentBuild: KernelResourcesStore["materializeEnvironmentBuild"] = async (
    buildId,
  ) => {
    if (!client) {
      return completeEnvironmentBuild(buildId, {
        status: "ready",
        artifact_ref: `snapshot://local/${buildId}.tar`,
        secrets_scrubbed: true,
      });
    }
    patch({ busy: true, error: null });
    try {
      const updated = await runApi(client.materializeEnvironmentBuild(buildId));
      const mat = updated.materialization;
      patch({
        environmentBuilds: state.environmentBuilds.map((b) => (b.id === buildId ? updated : b)),
        busy: false,
        notice: mat
          ? `Materialized ${updated.id} via ${mat.backend} (built=${mat.layers_built}, hit=${mat.layers_hit})`
          : `Materialized ${updated.id} -> ${updated.status}`,
      });
      return updated;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const invalidateEnvironmentBuild: KernelResourcesStore["invalidateEnvironmentBuild"] = async (
    buildId,
  ) => {
    if (!client) {
      let updated: EnvironmentBuildRecordView | null = null;
      const next = state.environmentBuilds.map((b) => {
        if (b.id !== buildId) return b;
        updated = { ...b, status: "gone", updated_at_ms: Date.now() };
        return updated;
      });
      patch({ environmentBuilds: next, notice: `Invalidated build ${buildId} -> gone`, error: null });
      return updated;
    }
    patch({ busy: true, error: null });
    try {
      const updated = await runApi(client.invalidateEnvironmentBuild(buildId));
      patch({
        environmentBuilds: state.environmentBuilds.map((b) => (b.id === buildId ? updated : b)),
        busy: false,
        notice: `Invalidated build ${updated.id} -> gone (INV-S19 cache evicted)`,
      });
      return updated;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const loadBuildDockerfile: KernelResourcesStore["loadBuildDockerfile"] = async (buildId) => {
    if (!client) {
      const build = state.environmentBuilds.find((b) => b.id === buildId);
      const rendered = build
        ? [
            "# syntax=docker/dockerfile:1.7",
            ...build.layers.map((l) => l.buildkit_stage ?? `# ${l.kind} (${l.layer_key})`),
          ].join("\n\n")
        : "# (build not found)";
      patch({ buildDockerfilesById: { ...state.buildDockerfilesById, [buildId]: rendered } });
      return rendered;
    }
    patch({ busy: true, error: null });
    try {
      const df = await runApi(client.getEnvironmentBuildDockerfile(buildId), "read");
      patch({
        buildDockerfilesById: { ...state.buildDockerfilesById, [buildId]: df },
        busy: false,
      });
      return df;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const deleteEnvironmentBuild: KernelResourcesStore["deleteEnvironmentBuild"] = async (
    buildId,
  ) => {
    if (!client) {
      patch({
        environmentBuilds: state.environmentBuilds.filter((b) => b.id !== buildId),
        notice: `Deleted build ${buildId}`,
        error: null,
      });
      return true;
    }
    patch({ busy: true, error: null });
    try {
      const res = await runApi(client.deleteEnvironmentBuild(buildId));
      patch({
        environmentBuilds: state.environmentBuilds.filter((b) => b.id !== buildId),
        busy: false,
        notice: `Deleted environment build ${buildId}`,
      });
      return res.deleted;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return false;
    }
  };

  const refreshGovernance: KernelResourcesStore["refreshGovernance"] = async () => {
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const { quota, pricing } = await runApi(
        Effect.all({
          quota: client.getWorkspaceQuota,
          pricing: client.getWhiteBoxPricing,
        }),
        "read",
      );
      patch({ quota, pricing, busy: false });
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
    }
  };

  const saveWorkspaceQuota: KernelResourcesStore["saveWorkspaceQuota"] = async (policy) => {
    if (!client) {
      const spentCost = state.usage.totals.cost_picodollars;
      const spentTokens = state.usage.totals.input_tokens + state.usage.totals.output_tokens;
      const denied =
        (policy.max_cost_picodollars != null && spentCost >= policy.max_cost_picodollars) ||
        (policy.max_total_tokens != null && spentTokens >= policy.max_total_tokens);
      const local: WorkspaceQuotaResponseView = {
        workspace_id: "default",
        policy,
        usage: {
          spent_cost_picodollars: spentCost,
          total_tokens: spentTokens,
          active_sessions: 0,
        },
        admission: denied
          ? { decision: "deny", code: "budget_reached", reason: "local quota exceeded" }
          : {
              decision: "allow",
              remaining_cost_picodollars:
                policy.max_cost_picodollars != null
                  ? Math.max(0, policy.max_cost_picodollars - spentCost)
                  : null,
            },
      };
      patch({ quota: local, notice: "Updated local workspace quota policy", error: null });
      return local;
    }
    patch({ busy: true, error: null });
    try {
      const saved = await runApi(client.setWorkspaceQuota(policy));
      patch({
        quota: saved,
        busy: false,
        notice:
          saved.admission.decision === "deny"
            ? `Quota saved — admission currently DENIED (${saved.admission.code})`
            : "Workspace quota policy updated",
      });
      return saved;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const saveWhiteBoxPricing: KernelResourcesStore["saveWhiteBoxPricing"] = async (overrides) => {
    if (!client) {
      const local: WhiteBoxPricingResponseView = {
        workspace_id: "default",
        unit: "picodollars_per_token",
        picodollars_per_dollar: 1_000_000_000_000,
        overrides,
        defaults: state.pricing?.defaults,
      };
      patch({ pricing: local, notice: "Updated local white-box pricing overrides", error: null });
      return local;
    }
    patch({ busy: true, error: null });
    try {
      const saved = await runApi(client.setWhiteBoxPricing(overrides));
      patch({
        pricing: {
          ...saved,
          defaults: saved.defaults ?? state.pricing?.defaults,
          picodollars_per_dollar: saved.picodollars_per_dollar ?? state.pricing?.picodollars_per_dollar,
        },
        busy: false,
        notice: `Saved ${Object.keys(saved.overrides).length} white-box pricing override(s)`,
      });
      return saved;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const refreshWorkflowRuns: KernelResourcesStore["refreshWorkflowRuns"] = async (query) => {
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const workflowRuns = await runApi(client.listWorkflowRuns(query), "read");
      patch({ workflowRuns, busy: false });
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
    }
  };

  const createWorkflowRun: KernelResourcesStore["createWorkflowRun"] = async (input) => {
    const now = Date.now();
    if (!client) {
      const local: WorkflowRunRecordView = {
        id: input.run_id ?? `wfr_local_${now}`,
        type: "workflow_run",
        workspace_id: "default",
        workflow_id: input.workflow_id,
        session_id: input.session_id ?? null,
        thread_id: input.session_id ? (input.thread_id ?? "main") : null,
        status: input.start_immediately ? "running" : "queued",
        dispatched: Boolean(input.start_immediately),
        result_unread: false,
        wakes_emitted: 0,
        wake_event_id: null,
        input: input.input ?? {},
        output: null,
        error: null,
        metadata: input.metadata ?? {},
        created_at_ms: now,
        updated_at_ms: now,
      };
      patch({
        workflowRuns: [local, ...state.workflowRuns],
        notice: `Created workflow run ${local.id} (${local.status})`,
        error: null,
      });
      return local;
    }
    patch({ busy: true, error: null });
    try {
      const created = await runApi(client.createWorkflowRun(input));
      patch({
        workflowRuns: [created, ...state.workflowRuns.filter((r) => r.id !== created.id)],
        busy: false,
        notice: `Created workflow run ${created.id} (${created.status})`,
      });
      return created;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const completeWorkflowRun: KernelResourcesStore["completeWorkflowRun"] = async (runId, input) => {
    const now = Date.now();
    if (!client) {
      let updated: WorkflowRunRecordView | null = null;
      const next = state.workflowRuns.map((r) => {
        if (r.id !== runId) return r;
        const isFail = input.status === "failed" || Boolean(input.error);
        const woke = Boolean(r.session_id);
        updated = {
          ...r,
          status: isFail ? "failed" : "completed",
          dispatched: true,
          output: isFail ? null : (input.output ?? { ok: true }),
          error: isFail ? (input.error ?? "workflow_failed") : null,
          result_unread: !woke,
          wakes_emitted: woke ? 1 : 0,
          wake_event_id: woke ? `sevt_wake_${now}` : null,
          updated_at_ms: now,
          completed_at_ms: now,
        };
        return updated;
      });
      patch({ workflowRuns: next, notice: `Settled workflow run ${runId}`, error: null });
      return updated;
    }
    patch({ busy: true, error: null });
    try {
      const updated = await runApi(client.completeWorkflowRun(runId, input));
      patch({
        workflowRuns: state.workflowRuns.map((r) => (r.id === runId ? updated : r)),
        busy: false,
        notice: updated.wake_event_id
          ? `Workflow run ${updated.id} -> ${updated.status} (auto-woke session via ${updated.wake_event_id})`
          : `Workflow run ${updated.id} -> ${updated.status}`,
      });
      return updated;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const cancelWorkflowRun: KernelResourcesStore["cancelWorkflowRun"] = async (runId) => {
    const now = Date.now();
    if (!client) {
      let updated: WorkflowRunRecordView | null = null;
      const next = state.workflowRuns.map((r) => {
        if (r.id !== runId) return r;
        updated = {
          ...r,
          status: "cancelled",
          result_unread: !r.session_id,
          wakes_emitted: r.session_id ? 1 : 0,
          updated_at_ms: now,
          cancelled_at_ms: now,
        };
        return updated;
      });
      patch({ workflowRuns: next, notice: `Cancelled workflow run ${runId}`, error: null });
      return updated;
    }
    patch({ busy: true, error: null });
    try {
      const updated = await runApi(client.cancelWorkflowRun(runId));
      patch({
        workflowRuns: state.workflowRuns.map((r) => (r.id === runId ? updated : r)),
        busy: false,
        notice: `Cancelled workflow run ${updated.id}`,
      });
      return updated;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const ackWorkflowRun: KernelResourcesStore["ackWorkflowRun"] = async (runId) => {
    if (!client) {
      let updated: WorkflowRunRecordView | null = null;
      const next = state.workflowRuns.map((r) => {
        if (r.id !== runId) return r;
        updated = { ...r, result_unread: false, updated_at_ms: Date.now() };
        return updated;
      });
      patch({ workflowRuns: next, notice: `Acknowledged workflow run ${runId}`, error: null });
      return updated;
    }
    patch({ busy: true, error: null });
    try {
      const updated = await runApi(client.ackWorkflowRun(runId));
      patch({
        workflowRuns: state.workflowRuns.map((r) => (r.id === runId ? updated : r)),
        busy: false,
        notice: `Acknowledged workflow run ${updated.id} (result delivered)`,
      });
      return updated;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return null;
    }
  };

  const deleteWorkflowRun: KernelResourcesStore["deleteWorkflowRun"] = async (runId) => {
    if (!client) {
      patch({
        workflowRuns: state.workflowRuns.filter((r) => r.id !== runId),
        notice: `Deleted workflow run ${runId}`,
        error: null,
      });
      return true;
    }
    patch({ busy: true, error: null });
    try {
      const res = await runApi(client.deleteWorkflowRun(runId));
      patch({
        workflowRuns: state.workflowRuns.filter((r) => r.id !== runId),
        busy: false,
        notice: `Deleted workflow run ${runId}`,
      });
      return res.deleted;
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
      return false;
    }
  };

  const refreshHarborEvals = async (): Promise<void> => {
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const bonds = await runApi(client.listBonds, "read");
      patch({
        bonds,
        harborEvalRuns: parseHarborEvalRuns(bonds),
        busy: false,
      });
    } catch (err) {
      patch({ busy: false, error: formatError(err) });
    }
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState: () => state,
    clearNotice: () => {
      sync.clearError();
      patch({ notice: null, error: null });
    },
    refreshAll,
    reconcile,
    purge,
    createVault,
    loadCredentials,
    upsertCredential,
    deleteCredential,
    createMemoryStore,
    loadMemories,
    writeMemory,
    loadMemoryVersions,
    redactMemoryVersion,
    upsertSkill,
    loadSkillVersions,
    createFile,
    loadFileContent,
    refreshUsage,
    compactSession,
    offloadThread,
    refreshEnvironments,
    createEnvironment,
    archiveEnvironment,
    deleteEnvironment,
    refreshEnvironmentBuilds,
    createEnvironmentBuild,
    completeEnvironmentBuild,
    materializeEnvironmentBuild,
    invalidateEnvironmentBuild,
    loadBuildDockerfile,
    deleteEnvironmentBuild,
    refreshGovernance,
    saveWorkspaceQuota,
    saveWhiteBoxPricing,
    refreshWorkflowRuns,
    createWorkflowRun,
    completeWorkflowRun,
    cancelWorkflowRun,
    ackWorkflowRun,
    deleteWorkflowRun,
    refreshHarborEvals,
  };
}
