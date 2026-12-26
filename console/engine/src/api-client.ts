import { Data, Effect } from "effect";
import type { LiveEventRecord } from "./http-transport.ts";
import { AuthPlugin, type AuthPluginError } from "./plugins/auth.ts";

export class ConsoleApiError extends Data.TaggedError("ConsoleApiError")<{
  readonly status: number;
  readonly code: string;
  readonly message: string;
}> {}

export interface AgentRecordView {
  readonly workspace_id: string;
  readonly agent_id: string;
  readonly name: string;
  readonly version: number;
  readonly provider: string;
  readonly model: string;
  readonly harness: string;
  readonly spec: unknown;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export interface SessionRecordView {
  readonly workspace_id: string;
  readonly session_id: string;
  readonly agent_id: string;
  readonly agent_version: number;
  readonly config: unknown;
  readonly status: string;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export interface BondRecordView {
  readonly workspace_id: string;
  readonly bond_id: string;
  readonly kind: string;
  readonly endpoint: string;
  readonly config: unknown;
  readonly status: string;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export interface VaultRecordView {
  readonly workspace_id: string;
  readonly vault_id: string;
  readonly name: string;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

/** Zero-leak wire metadata for credentials (strictly omits ciphertext & secrets). */
export interface CredentialSummaryView {
  readonly workspace_id: string;
  readonly vault_id: string;
  readonly credential_id: string;
  readonly kind: string;
  readonly display_name: string;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export interface UpsertCredentialInput {
  readonly credential_id?: string;
  readonly kind: "bearer" | "static_headers" | "oauth2" | string;
  readonly display_name: string;
  readonly secret: Record<string, unknown>;
}

export interface MemoryStoreRecordView {
  readonly workspace_id: string;
  readonly store_id: string;
  readonly name: string;
  readonly description: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export interface MemoryRecordView {
  readonly workspace_id: string;
  readonly store_id: string;
  readonly memory_id: string;
  readonly path: string;
  readonly content_sha256: string;
  readonly size_bytes: number;
  readonly version: number;
  readonly updated_at_ms: number;
}

export interface MemoryVersionRecordView {
  readonly workspace_id: string;
  readonly store_id: string;
  readonly memory_id: string;
  readonly version_id: string;
  readonly version: number;
  readonly content_sha256: string | null;
  readonly inline_content: string | null;
  readonly redacted_at_ms: number | null;
  readonly created_at_ms: number;
}

export interface SkillRecordView {
  readonly workspace_id: string;
  readonly skill_id: string;
  readonly name: string;
  readonly latest_version: number;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export interface SkillVersionRecordView {
  readonly workspace_id: string;
  readonly skill_id: string;
  readonly version: number;
  readonly blob_key: string;
  readonly sha256: string;
  readonly created_at_ms: number;
}

export interface UpsertSkillInput {
  readonly skill_id?: string;
  readonly name: string;
  readonly content: string;
}

export interface FileRecordView {
  readonly workspace_id: string;
  readonly file_id: string;
  readonly filename: string;
  readonly mime_type: string;
  readonly size_bytes: number;
  readonly blob_key: string;
  readonly sha256: string;
  readonly created_at_ms: number;
}

export interface CreateFileInput {
  readonly file_id?: string;
  readonly filename: string;
  readonly mime_type?: string;
  readonly content: string;
}

export interface FileWithContentResponse {
  readonly file: FileRecordView;
  readonly content: string | null;
}

export interface OffloadOutcomeView {
  readonly offloaded: boolean;
  readonly operation?: string;
  readonly archived_from_seq?: number;
  readonly archived_to_seq?: number;
  readonly archived_events?: number;
  readonly gc_deleted_rows?: number;
  readonly manifest_blob_key?: string;
}

export interface UsageEventRecordView {
  readonly workspace_id: string;
  readonly usage_event_id: string;
  readonly session_id: string;
  readonly thread_id: string;
  readonly provider: string;
  readonly model: string;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cost_picodollars: number;
  readonly created_at_ms: number;
}

export interface UsageSummaryResponse {
  readonly data: ReadonlyArray<UsageEventRecordView>;
  readonly totals: {
    readonly events_count: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cost_picodollars: number;
  };
}

export interface CreateAgentInput {
  readonly agent_id?: string;
  readonly name: string;
  readonly provider: string;
  readonly model: string;
  readonly harness?: string;
  readonly spec?: unknown;
}

export interface CreateSessionInput {
  readonly session_id?: string;
  readonly agent_id: string;
  readonly config?: unknown;
}

export interface SessionThreadHeadView {
  readonly workspace_id: string;
  readonly session_id: string;
  readonly thread_id: string;
  readonly applied_seq: number;
  readonly base_seq: number;
  readonly settled_seq: number;
  readonly phase: string;
  readonly ready_kind: string;
  readonly open_calls_count: number;
  readonly archived_seq: number;
  readonly updated_at_ms: number;
}

export interface SessionOutcomeSummaryView {
  readonly active_outcome: {
    readonly outcome_id: string;
    readonly outcome_seq: number;
    readonly description: string;
    readonly max_iterations: number;
    readonly current_iteration: number;
  } | null;
  readonly evaluations: ReadonlyArray<{
    readonly outcome_id: string;
    readonly result: string;
    readonly iteration: number;
    readonly explanation: string;
    readonly grader_thread_id?: string | null;
  }>;
}

export interface SessionEventsPageResponse {
  readonly data: ReadonlyArray<LiveEventRecord>;
  readonly has_more: boolean;
  readonly next_page?: string;
  readonly cursor?: string;
}

export interface ListSessionEventsOptions {
  readonly page?: string;
  readonly limit?: number;
  readonly order?: "asc" | "desc";
  readonly types?: ReadonlyArray<string>;
  readonly thread_id?: string;
  readonly after_seq?: number;
  readonly maxPages?: number;
}

export interface ConsoleApiClientConfig {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ConsoleApiClient {
  readonly listAgents: Effect.Effect<
    ReadonlyArray<AgentRecordView>,
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly createAgent: (
    input: CreateAgentInput,
  ) => Effect.Effect<AgentRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listSessions: Effect.Effect<
    ReadonlyArray<SessionRecordView>,
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly createSession: (
    input: CreateSessionInput,
  ) => Effect.Effect<SessionRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listBonds: Effect.Effect<
    ReadonlyArray<BondRecordView>,
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly listSessionEventsPage: (
    sessionId: string,
    opts?: ListSessionEventsOptions,
  ) => Effect.Effect<SessionEventsPageResponse, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listSessionEvents: (
    sessionId: string,
    opts?: ListSessionEventsOptions,
  ) => Effect.Effect<ReadonlyArray<LiveEventRecord>, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly compactSession: (
    sessionId: string,
    opts?: { readonly thread_id?: string; readonly reason?: string },
  ) => Effect.Effect<{ readonly head: unknown; readonly events: ReadonlyArray<LiveEventRecord> }, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly offloadThread: (
    sessionId: string,
    opts?: { readonly thread_id?: string; readonly mode?: "active" | "freeze" },
  ) => Effect.Effect<OffloadOutcomeView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listSessionThreads: (
    sessionId: string,
    includeArchived?: boolean,
  ) => Effect.Effect<ReadonlyArray<SessionThreadHeadView>, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly archiveSessionThread: (
    sessionId: string,
    threadId: string,
  ) => Effect.Effect<SessionThreadHeadView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly getSessionOutcomes: (
    sessionId: string,
  ) => Effect.Effect<SessionOutcomeSummaryView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listVaults: Effect.Effect<
    ReadonlyArray<VaultRecordView>,
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly createVault: (input: {
    readonly vault_id?: string;
    readonly name: string;
  }) => Effect.Effect<VaultRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listCredentials: (
    vaultId: string,
  ) => Effect.Effect<ReadonlyArray<CredentialSummaryView>, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly upsertCredential: (
    vaultId: string,
    input: UpsertCredentialInput,
  ) => Effect.Effect<CredentialSummaryView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly deleteCredential: (
    vaultId: string,
    credentialId: string,
  ) => Effect.Effect<{ readonly deleted: boolean; readonly mcp_servers_invalidated: number }, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listMemoryStores: Effect.Effect<
    ReadonlyArray<MemoryStoreRecordView>,
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly createMemoryStore: (input: {
    readonly store_id?: string;
    readonly name: string;
    readonly description?: string;
  }) => Effect.Effect<MemoryStoreRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listMemories: (
    storeId: string,
  ) => Effect.Effect<ReadonlyArray<MemoryRecordView>, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly writeMemory: (
    storeId: string,
    input: { readonly path: string; readonly content: string; readonly expected_version?: number },
  ) => Effect.Effect<
    { readonly memory: MemoryRecordView; readonly version: MemoryVersionRecordView },
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly listMemoryVersions: (
    storeId: string,
    memoryId: string,
  ) => Effect.Effect<ReadonlyArray<MemoryVersionRecordView>, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly redactMemoryVersion: (
    storeId: string,
    versionId: string,
  ) => Effect.Effect<MemoryVersionRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listSkills: Effect.Effect<
    ReadonlyArray<SkillRecordView>,
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly upsertSkill: (
    input: UpsertSkillInput,
  ) => Effect.Effect<
    { readonly skill: SkillRecordView; readonly version: SkillVersionRecordView },
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly listSkillVersions: (
    skillId: string,
  ) => Effect.Effect<ReadonlyArray<SkillVersionRecordView>, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listFiles: Effect.Effect<
    ReadonlyArray<FileRecordView>,
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly createFile: (
    input: CreateFileInput,
  ) => Effect.Effect<FileRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly getFile: (
    fileId: string,
    includeContent?: boolean,
  ) => Effect.Effect<FileWithContentResponse, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly getUsage: (
    sessionId?: string,
  ) => Effect.Effect<UsageSummaryResponse, AuthPluginError | ConsoleApiError, AuthPlugin>;
}

/**
 * Typed Effect-TS control-plane client for Console v2.
 * All requests derive credentials strictly from the injected `AuthPlugin` layer.
 */
export const makeConsoleApiClient = (config: ConsoleApiClientConfig): ConsoleApiClient => {
  const base = config.baseUrl.replace(/\/+$/, "");
  const fetcher = config.fetchImpl ?? globalThis.fetch;

  const requestJson = <T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Effect.Effect<T, AuthPluginError | ConsoleApiError, AuthPlugin> =>
    Effect.gen(function* () {
      const auth = yield* AuthPlugin;
      const headers = yield* auth.getHeaders;
      return yield* Effect.tryPromise({
        try: async () => {
          const res = await fetcher(`${base}${path}`, {
            method,
            headers:
              body !== undefined
                ? { "content-type": "application/json", ...headers }
                : headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
          });
          const text = await res.text();
          let parsed: unknown = null;
          if (text.length > 0) {
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
          }
          if (!res.ok) {
            const errObj =
              parsed && typeof parsed === "object" && "error" in parsed
                ? (parsed as { error?: { code?: string; message?: string } }).error
                : undefined;
            throw new ConsoleApiError({
              status: res.status,
              code: errObj?.code ?? `http_${res.status}`,
              message: errObj?.message ?? (text || `HTTP ${res.status}`),
            });
          }
          return parsed as T;
        },
        catch: (err) => {
          if (err instanceof ConsoleApiError) return err;
          return new ConsoleApiError({
            status: 0,
            code: "network_error",
            message: err instanceof Error ? err.message : String(err),
          });
        },
      });
    });

  return {
    listAgents: requestJson<{ data?: AgentRecordView[] }>("GET", "/v1/agents").pipe(
      Effect.map((r) => r.data ?? []),
    ),
    createAgent: (input) =>
      requestJson<AgentRecordView>("POST", "/v1/agents", {
        ...input,
        harness: input.harness ?? "pomdp-shielded",
        spec: input.spec ?? {},
      }),
    listSessions: requestJson<{ data?: SessionRecordView[] }>("GET", "/v1/sessions").pipe(
      Effect.map((r) => r.data ?? []),
    ),
    createSession: (input) =>
      requestJson<SessionRecordView>("POST", "/v1/sessions", {
        ...input,
        config: input.config ?? {},
      }),
    listBonds: requestJson<{ data?: BondRecordView[] }>("GET", "/v1/bonds").pipe(
      Effect.map((r) => r.data ?? []),
    ),
    listSessionEventsPage: (sessionId, opts) => {
      const qs = new URLSearchParams();
      if (opts?.page) qs.set("page", opts.page);
      if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
      if (opts?.order) qs.set("order", opts.order);
      if (opts?.types && opts.types.length > 0) qs.set("types", opts.types.join(","));
      if (opts?.thread_id) qs.set("thread_id", opts.thread_id);
      if (opts?.after_seq !== undefined) qs.set("after_seq", String(opts.after_seq));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return requestJson<{
        data?: LiveEventRecord[];
        has_more?: boolean;
        next_page?: string;
        cursor?: string;
      }>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/events${suffix}`).pipe(
        Effect.map((r) => ({
          data: r.data ?? [],
          has_more: Boolean(r.has_more && r.next_page),
          next_page: r.next_page,
          cursor: r.cursor,
        })),
      );
    },
    listSessionEvents: (sessionId, opts) =>
      Effect.gen(function* () {
        const maxPages = Math.max(1, opts?.maxPages ?? 32);
        const collected: LiveEventRecord[] = [];
        let cursor = opts?.page;
        for (let i = 0; i < maxPages; i += 1) {
          const qs = new URLSearchParams();
          if (cursor) qs.set("page", cursor);
          if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
          if (opts?.order) qs.set("order", opts.order);
          if (opts?.types && opts.types.length > 0) qs.set("types", opts.types.join(","));
          if (opts?.thread_id) qs.set("thread_id", opts.thread_id);
          if (opts?.after_seq !== undefined && i === 0) {
            qs.set("after_seq", String(opts.after_seq));
          }
          const suffix = qs.toString() ? `?${qs.toString()}` : "";
          const page = yield* requestJson<{
            data?: LiveEventRecord[];
            has_more?: boolean;
            next_page?: string;
          }>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/events${suffix}`);
          if (page.data && page.data.length > 0) {
            collected.push(...page.data);
          }
          if (!page.has_more || !page.next_page) {
            break;
          }
          cursor = page.next_page;
        }
        return collected;
      }),
    compactSession: (sessionId, opts) =>
      requestJson<{ head: unknown; events: LiveEventRecord[] }>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/compact`,
        { thread_id: opts?.thread_id ?? "main", reason: opts?.reason },
      ),
    offloadThread: (sessionId, opts) =>
      requestJson<OffloadOutcomeView>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/threads/${encodeURIComponent(opts?.thread_id ?? "main")}/offload`,
        { mode: opts?.mode ?? "active" },
      ),
    listSessionThreads: (sessionId, includeArchived) => {
      const qs = includeArchived ? "?include_archived=true" : "";
      return requestJson<{ data?: SessionThreadHeadView[] }>(
        "GET",
        `/v1/sessions/${encodeURIComponent(sessionId)}/threads${qs}`,
      ).pipe(Effect.map((r) => r.data ?? []));
    },
    archiveSessionThread: (sessionId, threadId) =>
      requestJson<SessionThreadHeadView>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/threads/${encodeURIComponent(threadId)}/archive`,
      ),
    getSessionOutcomes: (sessionId) =>
      requestJson<SessionOutcomeSummaryView>(
        "GET",
        `/v1/sessions/${encodeURIComponent(sessionId)}/outcomes`,
      ),
    listVaults: requestJson<{ data?: VaultRecordView[] }>("GET", "/v1/vaults").pipe(
      Effect.map((r) => r.data ?? []),
    ),
    createVault: (input) => requestJson<VaultRecordView>("POST", "/v1/vaults", input),
    listCredentials: (vaultId) =>
      requestJson<{ data?: CredentialSummaryView[] }>(
        "GET",
        `/v1/vaults/${encodeURIComponent(vaultId)}/credentials`,
      ).pipe(Effect.map((r) => r.data ?? [])),
    upsertCredential: (vaultId, input) =>
      requestJson<CredentialSummaryView>(
        "POST",
        `/v1/vaults/${encodeURIComponent(vaultId)}/credentials`,
        input,
      ),
    deleteCredential: (vaultId, credentialId) =>
      requestJson<{ deleted: boolean; mcp_servers_invalidated: number }>(
        "DELETE",
        `/v1/vaults/${encodeURIComponent(vaultId)}/credentials/${encodeURIComponent(credentialId)}`,
      ),
    listMemoryStores: requestJson<{ data?: MemoryStoreRecordView[] }>("GET", "/v1/memory-stores").pipe(
      Effect.map((r) => r.data ?? []),
    ),
    createMemoryStore: (input) =>
      requestJson<MemoryStoreRecordView>("POST", "/v1/memory-stores", input),
    listMemories: (storeId) =>
      requestJson<{ data?: MemoryRecordView[] }>(
        "GET",
        `/v1/memory-stores/${encodeURIComponent(storeId)}/memories`,
      ).pipe(Effect.map((r) => r.data ?? [])),
    writeMemory: (storeId, input) =>
      requestJson<{ memory: MemoryRecordView; version: MemoryVersionRecordView }>(
        "POST",
        `/v1/memory-stores/${encodeURIComponent(storeId)}/memories`,
        input,
      ),
    listMemoryVersions: (storeId, memoryId) =>
      requestJson<{ data?: MemoryVersionRecordView[] }>(
        "GET",
        `/v1/memory-stores/${encodeURIComponent(storeId)}/memories/${encodeURIComponent(memoryId)}/versions`,
      ).pipe(Effect.map((r) => r.data ?? [])),
    redactMemoryVersion: (storeId, versionId) =>
      requestJson<MemoryVersionRecordView>(
        "POST",
        `/v1/memory-stores/${encodeURIComponent(storeId)}/versions/${encodeURIComponent(versionId)}/redact`,
      ),
    listSkills: requestJson<{ data?: SkillRecordView[] }>("GET", "/v1/skills").pipe(
      Effect.map((r) => r.data ?? []),
    ),
    upsertSkill: (input) =>
      requestJson<{ skill: SkillRecordView; version: SkillVersionRecordView }>(
        "POST",
        "/v1/skills",
        input,
      ),
    listSkillVersions: (skillId) =>
      requestJson<{ data?: SkillVersionRecordView[] }>(
        "GET",
        `/v1/skills/${encodeURIComponent(skillId)}/versions`,
      ).pipe(Effect.map((r) => r.data ?? [])),
    listFiles: requestJson<{ data?: FileRecordView[] }>("GET", "/v1/files").pipe(
      Effect.map((r) => r.data ?? []),
    ),
    createFile: (input) =>
      requestJson<FileRecordView>("POST", "/v1/files", {
        ...input,
        mime_type: input.mime_type ?? "text/plain; charset=utf-8",
      }),
    getFile: (fileId, includeContent = true) =>
      requestJson<FileWithContentResponse | FileRecordView>(
        "GET",
        `/v1/files/${encodeURIComponent(fileId)}${includeContent ? "?include_content=true" : ""}`,
      ).pipe(
        Effect.map((r) =>
          "file" in r ? r : { file: r, content: null },
        ),
      ),
    getUsage: (sessionId) =>
      requestJson<{
        data?: UsageEventRecordView[];
        totals?: UsageSummaryResponse["totals"];
      }>(
        "GET",
        sessionId ? `/v1/usage?session_id=${encodeURIComponent(sessionId)}` : "/v1/usage",
      ).pipe(
        Effect.map((r) => {
          const data = r.data ?? [];
          if (r.totals) return { data, totals: r.totals };
          let input_tokens = 0;
          let output_tokens = 0;
          let cost_picodollars = 0;
          for (const u of data) {
            input_tokens += u.input_tokens;
            output_tokens += u.output_tokens;
            cost_picodollars += u.cost_picodollars;
          }
          return {
            data,
            totals: {
              events_count: data.length,
              input_tokens,
              output_tokens,
              cost_picodollars,
            },
          };
        }),
      ),
  };
};
