import { Effect, type Layer } from "effect";
import {
  type ConsoleApiClient,
  type CreateFileInput,
  type CredentialSummaryView,
  type FileRecordView,
  type MemoryRecordView,
  type MemoryStoreRecordView,
  type MemoryVersionRecordView,
  type OffloadOutcomeView,
  type SkillRecordView,
  type SkillVersionRecordView,
  type UpsertCredentialInput,
  type UpsertSkillInput,
  type UsageSummaryResponse,
  type VaultRecordView,
  makeConsoleApiClient,
} from "./api-client.ts";
import type { AuthPlugin } from "./plugins/auth.ts";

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

  let state: KernelResourcesState = {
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
    busy: false,
    error: null,
    notice: null,
    loadedOnce: !client,
  };

  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const patch = (next: Partial<KernelResourcesState>) => {
    state = { ...state, ...next };
    notify();
  };

  const runApi = async <T>(
    eff: Effect.Effect<T, unknown, AuthPlugin>,
  ): Promise<T> => Effect.runPromise(eff.pipe(Effect.provide(config.authLayer)));

  const refreshAll = async (): Promise<void> => {
    if (!client) return;
    patch({ busy: true, error: null });
    try {
      const results = await runApi(
        Effect.all({
          vaults: client.listVaults.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<VaultRecordView>)),
          memoryStores: client.listMemoryStores.pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<MemoryStoreRecordView>),
          ),
          skills: client.listSkills.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SkillRecordView>)),
          files: client.listFiles.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<FileRecordView>)),
          usage: client
            .getUsage(state.usageSessionFilter || undefined)
            .pipe(Effect.orElseSucceed(() => EMPTY_USAGE)),
        }),
      );
      patch({
        vaults: results.vaults,
        memoryStores: results.memoryStores,
        skills: results.skills,
        files: results.files,
        usage: results.usage,
        busy: false,
        error: null,
        loadedOnce: true,
      });
    } catch (err) {
      patch({ busy: false, error: formatError(err), loadedOnce: true });
    }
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
      const items = await runApi(client.listCredentials(vaultId));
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
      const items = await runApi(client.listMemories(storeId));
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
      const items = await runApi(client.listMemoryVersions(storeId, memoryId));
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
      const items = await runApi(client.listSkillVersions(skillId));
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
      const res = await runApi(client.getFile(fileId, true));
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
      const usage = await runApi(client.getUsage(filter || undefined));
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

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState: () => state,
    clearNotice: () => patch({ notice: null, error: null }),
    refreshAll,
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
  };
}
