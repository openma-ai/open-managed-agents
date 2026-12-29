import { Data, Effect, SubscriptionRef } from "effect";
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

export interface HarborEvalRunView {
  readonly bond_id: string;
  readonly task_id: string;
  readonly task_digest: string | null;
  readonly mode: string;
  readonly status: string;
  readonly reward: number | null;
  readonly rewards: Readonly<Record<string, unknown>>;
  readonly session_id: string | null;
  readonly trajectory_schema_version: string | null;
  readonly elapsed_ms: number;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export function parseHarborEvalRuns(
  bonds: ReadonlyArray<BondRecordView>,
): ReadonlyArray<HarborEvalRunView> {
  return bonds
    .filter((b) => b.kind === "eval_run")
    .map((b) => {
      const cfg =
        b.config && typeof b.config === "object"
          ? (b.config as Record<string, unknown>)
          : {};
      const rewards =
        cfg.rewards && typeof cfg.rewards === "object"
          ? (cfg.rewards as Record<string, unknown>)
          : {};
      const rawReward = rewards.reward;
      const reward = typeof rawReward === "number" && Number.isFinite(rawReward) ? rawReward : null;
      return {
        bond_id: b.bond_id,
        task_id:
          typeof cfg.task_id === "string" && cfg.task_id.trim()
            ? cfg.task_id
            : b.endpoint.replace(/^harbor:\/\//, ""),
        task_digest: typeof cfg.task_digest === "string" ? cfg.task_digest : null,
        mode: typeof cfg.mode === "string" ? cfg.mode : "agent",
        status: b.status,
        reward,
        rewards,
        session_id: typeof cfg.session_id === "string" && cfg.session_id.trim() ? cfg.session_id : null,
        trajectory_schema_version:
          typeof cfg.trajectory_schema_version === "string" ? cfg.trajectory_schema_version : null,
        elapsed_ms: typeof cfg.elapsed_ms === "number" && Number.isFinite(cfg.elapsed_ms) ? cfg.elapsed_ms : 0,
        created_at_ms: b.created_at_ms,
        updated_at_ms: b.updated_at_ms,
      };
    })
    .sort((a, b) => b.created_at_ms - a.created_at_ms || a.bond_id.localeCompare(b.bond_id));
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

export type EnvPrepStrategy =
  | "sandbox_native_first"
  | "build_kit_first"
  | "snapshot_first"
  | "direct_live_setup";
export type EnvPrepBackend = "sandbox_native" | "build_kit" | "snapshot" | "direct_live";
export type EnvLayerKind = "base_image" | "env_packages" | "github_repo_overlay";
export type EnvironmentBuildStatus =
  | "pending"
  | "building"
  | "ready"
  | "failed"
  | "gone"
  | "archived";

export interface EnvPackagesSpec {
  readonly apt?: ReadonlyArray<string>;
  readonly pip?: ReadonlyArray<string>;
  readonly npm?: ReadonlyArray<string>;
  readonly cargo?: ReadonlyArray<string>;
  readonly go?: ReadonlyArray<string>;
  readonly gem?: ReadonlyArray<string>;
}

export interface GithubRepoLayerInput {
  readonly url: string;
  readonly resolved_commit_sha: string;
  readonly requested_ref?: string;
  readonly mount_path?: string;
  readonly is_private?: boolean;
}

export interface SanitizedGithubRepoRef {
  readonly url: string;
  readonly resolved_commit_sha: string;
  readonly requested_ref?: string;
  readonly mount_path: string;
  readonly is_private: boolean;
}

export interface EnvLayerNodeView {
  readonly kind: EnvLayerKind;
  readonly layer_key: string;
  readonly parent_layer_key: string | null;
  readonly workspace_scope: string | null;
  readonly requires_secret_scrub: boolean;
  readonly descriptor: unknown;
  readonly buildkit_stage: string | null;
}

export interface EnvLayerStackPlanView {
  readonly strategy: EnvPrepStrategy;
  readonly sandbox_native_available?: boolean;
  readonly buildkit_available: boolean;
  readonly effective_backend: EnvPrepBackend;
  readonly skip_layer_cache: boolean;
  readonly layers: ReadonlyArray<EnvLayerNodeView>;
  readonly top_layer_key: string;
}

export interface EnvironmentRecordView {
  readonly id: string;
  readonly type: string;
  readonly workspace_id: string;
  readonly name: string;
  readonly description: string | null;
  readonly config: {
    readonly type?: string;
    readonly networking?: { readonly type?: string };
    readonly packages?: EnvPackagesSpec;
    readonly [key: string]: unknown;
  };
  readonly metadata: Record<string, unknown>;
  readonly scope: string | null;
  readonly prep_strategy: EnvPrepStrategy;
  readonly status: string;
  readonly archived_at: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
  readonly _oma?: { readonly sandbox_image?: string; readonly [key: string]: unknown };
}

export interface CreateEnvironmentInput {
  readonly environment_id?: string;
  readonly name: string;
  readonly description?: string;
  readonly prep_strategy?: EnvPrepStrategy;
  readonly config?: {
    readonly type?: string;
    readonly networking?: { readonly type?: string };
    readonly packages?: EnvPackagesSpec;
  };
  readonly _oma?: { readonly sandbox_image?: string };
}

export interface EnvironmentBuildMaterializationView {
  readonly backend: EnvPrepBackend;
  readonly layers_built: number;
  readonly layers_hit: number;
  readonly single_flight_joins: number;
}

export interface EnvironmentBuildRecordView {
  readonly id: string;
  readonly type: string;
  readonly workspace_id: string;
  readonly environment_id: string;
  readonly parent_build_id?: string | null;
  readonly strategy: EnvPrepStrategy;
  readonly backend: EnvPrepBackend;
  readonly status: EnvironmentBuildStatus;
  readonly top_layer_key: string;
  readonly parent_layer_key?: string | null;
  readonly skip_layer_cache: boolean;
  readonly layers: ReadonlyArray<EnvLayerNodeView>;
  readonly github_repos: ReadonlyArray<SanitizedGithubRepoRef>;
  readonly artifact_ref?: string | null;
  readonly secrets_scrubbed: boolean;
  readonly build_epoch: number;
  readonly cache_hits: number;
  readonly error_message?: string | null;
  readonly metadata: Record<string, unknown>;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
  readonly completed_at_ms?: number | null;
  readonly archived_at_ms?: number | null;
  readonly single_flight_deduped?: boolean;
  readonly materialization?: EnvironmentBuildMaterializationView;
}

export interface CreateEnvironmentBuildInput {
  readonly environment_id: string;
  readonly build_id?: string;
  readonly strategy?: EnvPrepStrategy;
  readonly sandbox_native_available?: boolean;
  readonly buildkit_available?: boolean;
  readonly base_image?: string;
  readonly github_repos?: ReadonlyArray<GithubRepoLayerInput>;
  readonly force_rebuild?: boolean;
  readonly metadata?: Record<string, unknown>;
}

export interface CompleteEnvironmentBuildInput {
  readonly status?: EnvironmentBuildStatus;
  readonly artifact_ref?: string;
  readonly secrets_scrubbed?: boolean;
  readonly error_message?: string;
}

export interface ModelRateCardView {
  readonly input_per_token: number;
  readonly output_per_token: number;
  readonly cache_read_per_token: number;
  readonly cache_creation_per_token: number;
}

export interface WorkspaceQuotaPolicyView {
  readonly max_cost_picodollars?: number | null;
  readonly max_total_tokens?: number | null;
  readonly max_active_sessions?: number | null;
  readonly soft_warning_ratio_bps?: number | null;
}

export interface WorkspaceUsageSummaryView {
  readonly spent_cost_picodollars: number;
  readonly total_tokens: number;
  readonly active_sessions: number;
}

export type AdmissionDecisionView =
  | {
      readonly decision: "allow";
      readonly remaining_cost_picodollars?: number | null;
      readonly warning?: string | null;
    }
  | {
      readonly decision: "deny";
      readonly code: string;
      readonly reason: string;
      readonly retry_after_ms?: number | null;
    };

export interface WorkspaceQuotaResponseView {
  readonly workspace_id: string;
  readonly policy: WorkspaceQuotaPolicyView;
  readonly usage: WorkspaceUsageSummaryView;
  readonly admission: AdmissionDecisionView;
}

export interface WhiteBoxPricingResponseView {
  readonly workspace_id: string;
  readonly unit: string;
  readonly picodollars_per_dollar?: number;
  readonly overrides: Readonly<Record<string, ModelRateCardView>>;
  readonly defaults?: Readonly<Record<string, ModelRateCardView>>;
}

export type WorkflowRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface WorkflowRunRecordView {
  readonly id: string;
  readonly type: string;
  readonly workspace_id: string;
  readonly workflow_id: string;
  readonly session_id?: string | null;
  readonly thread_id?: string | null;
  readonly status: WorkflowRunStatus;
  readonly dispatched: boolean;
  readonly result_unread: boolean;
  readonly wakes_emitted: number;
  readonly wake_event_id?: string | null;
  readonly input: unknown;
  readonly output?: unknown;
  readonly error?: string | null;
  readonly metadata: Record<string, unknown>;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
  readonly completed_at_ms?: number | null;
  readonly cancelled_at_ms?: number | null;
}

export interface CreateWorkflowRunInput {
  readonly workflow_id: string;
  readonly run_id?: string;
  readonly session_id?: string;
  readonly thread_id?: string;
  readonly input?: unknown;
  readonly metadata?: Record<string, unknown>;
  readonly start_immediately?: boolean;
}

export interface CompleteWorkflowRunInput {
  readonly status?: "completed" | "failed";
  readonly output?: unknown;
  readonly error?: string;
}

export interface ListWorkflowRunsQuery {
  readonly session_id?: string;
  readonly workflow_id?: string;
  readonly status?: string;
  readonly unread_only?: boolean;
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

export interface AuthDiagnosticsView {
  readonly oidc_jwks_configured?: boolean;
  readonly jwt_hs256_configured?: boolean;
  readonly trusted_proxy_configured?: boolean;
  readonly jwks_fsm?: string;
}

export interface AuthSessionIntrospectionView {
  readonly authenticated: boolean;
  readonly workspace_id: string;
  readonly subject_id: string;
  readonly scopes: ReadonlyArray<string>;
  readonly auth_kind?: string;
  readonly diagnostics?: AuthDiagnosticsView;
}

export interface ConsoleApiClient {
  readonly getAuthSession: Effect.Effect<
    AuthSessionIntrospectionView,
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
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
  readonly listEnvironments: (
    includeArchived?: boolean,
  ) => Effect.Effect<ReadonlyArray<EnvironmentRecordView>, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly createEnvironment: (
    input: CreateEnvironmentInput,
  ) => Effect.Effect<EnvironmentRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly archiveEnvironment: (
    envId: string,
  ) => Effect.Effect<EnvironmentRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly deleteEnvironment: (
    envId: string,
  ) => Effect.Effect<{ readonly id: string; readonly deleted: boolean }, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly planEnvironmentLayers: (
    envId: string,
    input?: {
      readonly strategy?: EnvPrepStrategy;
      readonly sandbox_native_available?: boolean;
      readonly buildkit_available?: boolean;
      readonly base_image?: string;
      readonly github_repos?: ReadonlyArray<GithubRepoLayerInput>;
    },
  ) => Effect.Effect<EnvLayerStackPlanView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listEnvironmentBuilds: (opts?: {
    readonly environment_id?: string;
    readonly status?: string;
    readonly include_archived?: boolean;
  }) => Effect.Effect<ReadonlyArray<EnvironmentBuildRecordView>, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly createEnvironmentBuild: (
    input: CreateEnvironmentBuildInput,
  ) => Effect.Effect<EnvironmentBuildRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly completeEnvironmentBuild: (
    buildId: string,
    input: CompleteEnvironmentBuildInput,
  ) => Effect.Effect<EnvironmentBuildRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly materializeEnvironmentBuild: (
    buildId: string,
  ) => Effect.Effect<EnvironmentBuildRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly invalidateEnvironmentBuild: (
    buildId: string,
  ) => Effect.Effect<EnvironmentBuildRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly getEnvironmentBuildDockerfile: (
    buildId: string,
  ) => Effect.Effect<string, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly deleteEnvironmentBuild: (
    buildId: string,
  ) => Effect.Effect<{ readonly id: string; readonly deleted: boolean }, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly getWorkspaceQuota: Effect.Effect<
    WorkspaceQuotaResponseView,
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly setWorkspaceQuota: (
    policy: WorkspaceQuotaPolicyView,
  ) => Effect.Effect<WorkspaceQuotaResponseView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly getWhiteBoxPricing: Effect.Effect<
    WhiteBoxPricingResponseView,
    AuthPluginError | ConsoleApiError,
    AuthPlugin
  >;
  readonly setWhiteBoxPricing: (
    overrides: Readonly<Record<string, ModelRateCardView>>,
  ) => Effect.Effect<WhiteBoxPricingResponseView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly listWorkflowRuns: (
    query?: ListWorkflowRunsQuery,
  ) => Effect.Effect<ReadonlyArray<WorkflowRunRecordView>, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly createWorkflowRun: (
    input: CreateWorkflowRunInput,
  ) => Effect.Effect<WorkflowRunRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly completeWorkflowRun: (
    runId: string,
    input: CompleteWorkflowRunInput,
  ) => Effect.Effect<WorkflowRunRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly cancelWorkflowRun: (
    runId: string,
  ) => Effect.Effect<WorkflowRunRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly ackWorkflowRun: (
    runId: string,
  ) => Effect.Effect<WorkflowRunRecordView, AuthPluginError | ConsoleApiError, AuthPlugin>;
  readonly deleteWorkflowRun: (
    runId: string,
  ) => Effect.Effect<{ readonly id: string; readonly deleted: boolean }, AuthPluginError | ConsoleApiError, AuthPlugin>;
}

/**
 * Typed Effect-TS control-plane client for Console v2.
 * All requests derive credentials strictly from the injected `AuthPlugin` layer.
 */
export const makeConsoleApiClient = (config: ConsoleApiClientConfig): ConsoleApiClient => {
  const base = config.baseUrl.replace(/\/+$/, "");
  const fetcher = config.fetchImpl ?? globalThis.fetch;

  const requestJson = <T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Effect.Effect<T, AuthPluginError | ConsoleApiError, AuthPlugin> =>
    Effect.gen(function* () {
      const auth = yield* AuthPlugin;
      const headers = yield* auth.getHeaders;
      const activeSession = yield* SubscriptionRef.get(auth.sessionRef);
      const credentials = activeSession?.requestCredentials;
      return yield* Effect.tryPromise({
        try: async () => {
          const res = await fetcher(`${base}${path}`, {
            method,
            ...(credentials ? { credentials } : {}),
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

  const requestText = (
    path: string,
  ): Effect.Effect<string, AuthPluginError | ConsoleApiError, AuthPlugin> =>
    Effect.gen(function* () {
      const auth = yield* AuthPlugin;
      const headers = yield* auth.getHeaders;
      const activeSession = yield* SubscriptionRef.get(auth.sessionRef);
      const credentials = activeSession?.requestCredentials;
      return yield* Effect.tryPromise({
        try: async () => {
          const res = await fetcher(`${base}${path}`, {
            method: "GET",
            ...(credentials ? { credentials } : {}),
            headers,
          });
          const text = await res.text();
          if (!res.ok) {
            let errCode = `http_${res.status}`;
            let errMsg = text || `HTTP ${res.status}`;
            try {
              const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
              if (parsed.error?.code) errCode = parsed.error.code;
              if (parsed.error?.message) errMsg = parsed.error.message;
            } catch {
              // plain-text error body
            }
            throw new ConsoleApiError({ status: res.status, code: errCode, message: errMsg });
          }
          return text;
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
    getAuthSession: requestJson<AuthSessionIntrospectionView>("GET", "/v1/auth/session"),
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
    listEnvironments: (includeArchived = false) => {
      const qs = includeArchived ? "?include_archived=true" : "";
      return requestJson<{ data?: EnvironmentRecordView[] }>("GET", `/v1/environments${qs}`).pipe(
        Effect.map((r) => r.data ?? []),
      );
    },
    createEnvironment: (input) =>
      requestJson<EnvironmentRecordView>("POST", "/v1/environments", input),
    archiveEnvironment: (envId) =>
      requestJson<EnvironmentRecordView>(
        "POST",
        `/v1/environments/${encodeURIComponent(envId)}/archive`,
      ),
    deleteEnvironment: (envId) =>
      requestJson<{ id: string; deleted: boolean }>(
        "DELETE",
        `/v1/environments/${encodeURIComponent(envId)}`,
      ),
    planEnvironmentLayers: (envId, input) =>
      requestJson<EnvLayerStackPlanView>(
        "POST",
        `/v1/environments/${encodeURIComponent(envId)}/plan_layers`,
        input ?? {},
      ),
    listEnvironmentBuilds: (opts) => {
      const qs = new URLSearchParams();
      if (opts?.environment_id) qs.set("environment_id", opts.environment_id);
      if (opts?.status) qs.set("status", opts.status);
      if (opts?.include_archived) qs.set("include_archived", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return requestJson<{ data?: EnvironmentBuildRecordView[] }>(
        "GET",
        `/v1/environment_builds${suffix}`,
      ).pipe(Effect.map((r) => r.data ?? []));
    },
    createEnvironmentBuild: (input) =>
      requestJson<EnvironmentBuildRecordView>("POST", "/v1/environment_builds", input),
    completeEnvironmentBuild: (buildId, input) =>
      requestJson<EnvironmentBuildRecordView>(
        "POST",
        `/v1/environment_builds/${encodeURIComponent(buildId)}/complete`,
        input,
      ),
    materializeEnvironmentBuild: (buildId) =>
      requestJson<EnvironmentBuildRecordView>(
        "POST",
        `/v1/environment_builds/${encodeURIComponent(buildId)}/materialize`,
      ),
    invalidateEnvironmentBuild: (buildId) =>
      requestJson<EnvironmentBuildRecordView>(
        "POST",
        `/v1/environment_builds/${encodeURIComponent(buildId)}/invalidate`,
      ),
    getEnvironmentBuildDockerfile: (buildId) =>
      requestText(`/v1/environment_builds/${encodeURIComponent(buildId)}/dockerfile`),
    deleteEnvironmentBuild: (buildId) =>
      requestJson<{ id: string; deleted: boolean }>(
        "DELETE",
        `/v1/environment_builds/${encodeURIComponent(buildId)}`,
      ),
    getWorkspaceQuota: requestJson<WorkspaceQuotaResponseView>("GET", "/v1/governance/quota"),
    setWorkspaceQuota: (policy) =>
      requestJson<WorkspaceQuotaResponseView>("PUT", "/v1/governance/quota", policy),
    getWhiteBoxPricing: requestJson<WhiteBoxPricingResponseView>("GET", "/v1/governance/pricing"),
    setWhiteBoxPricing: (overrides) =>
      requestJson<WhiteBoxPricingResponseView>("PUT", "/v1/governance/pricing", { overrides }),
    listWorkflowRuns: (query) => {
      const qs = new URLSearchParams();
      if (query?.session_id) qs.set("session_id", query.session_id);
      if (query?.workflow_id) qs.set("workflow_id", query.workflow_id);
      if (query?.status) qs.set("status", query.status);
      if (query?.unread_only) qs.set("unread_only", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return requestJson<{ data?: WorkflowRunRecordView[] }>(
        "GET",
        `/v1/workflow_runs${suffix}`,
      ).pipe(Effect.map((r) => r.data ?? []));
    },
    createWorkflowRun: (input) =>
      requestJson<WorkflowRunRecordView>("POST", "/v1/workflow_runs", input),
    completeWorkflowRun: (runId, input) =>
      requestJson<WorkflowRunRecordView>(
        "POST",
        `/v1/workflow_runs/${encodeURIComponent(runId)}/complete`,
        input,
      ),
    cancelWorkflowRun: (runId) =>
      requestJson<WorkflowRunRecordView>(
        "POST",
        `/v1/workflow_runs/${encodeURIComponent(runId)}/cancel`,
      ),
    ackWorkflowRun: (runId) =>
      requestJson<WorkflowRunRecordView>(
        "POST",
        `/v1/workflow_runs/${encodeURIComponent(runId)}/ack`,
      ),
    deleteWorkflowRun: (runId) =>
      requestJson<{ id: string; deleted: boolean }>(
        "DELETE",
        `/v1/workflow_runs/${encodeURIComponent(runId)}`,
      ),
  };
};
