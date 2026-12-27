import type { SandboxTokenIssueRequest, SandboxTokenIssueResult } from "./sandbox-token-rpc";
import type { ManagedAcpExecutionChannels, ManagedAcpExecutionChannelsRequest, ManagedAcpExecutionChannelsResult } from "./acp-execution-channels-rpc";

export interface Env {
  OMA_SESSION_EXECUTION_LEASE_TTL_MS?: string;
  OMA_SESSION_EXECUTION_PROGRESS_TIMEOUT_MS?: string;
  CONFIG_KV: KVNamespace;
  /** @deprecated Pre-shard binding. Equivalent to AUTH_DB_00 (the original
   *  openma-auth database) for back-compat during the shard rollout. New
   *  code MUST use `getShardForTenant(env, tenantId)` from
   *  @open-managed-agents/sql-client to route to the correct shard. */
  MAIN_DB: D1Database;
  /** Tenant→shard routing table. Holds tenant_shard + shard_pool tables.
   *  Every per-tenant query reads this first (cached in SHARD_CACHE_KV
   *  with 1hr TTL). See packages/sql-client/src/shard.ts. */
  ROUTER_DB?: D1Database;
  /** Tenant data shard 0 — the original openma-auth, holds all
   *  pre-shard tenants. */
  AUTH_DB_00?: D1Database;
  AUTH_DB_01?: D1Database;
  AUTH_DB_02?: D1Database;
  AUTH_DB_03?: D1Database;
  /** Integration subsystem D1 (linear_* / github_* / slack_* tables).
   *  Separate database from MAIN_DB to isolate webhook write traffic and
   *  let the integration subsystem evolve schema independently.
   *  Optional on workers that don't touch integration tables (sandbox /
   *  agent workers). Required on apps/main and apps/integrations. */
  INTEGRATIONS_DB?: D1Database;
  SEND_EMAIL?: SendEmail;
  // SESSION_DO and SANDBOX are only in sandbox workers
  SESSION_DO?: DurableObjectNamespace;
  SANDBOX?: DurableObjectNamespace;
  /** Remote QuickJS Durable Object deployed in the dedicated code-mode Worker. */
  CODEMODE_SANDBOX?: DurableObjectNamespace;
  WORKSPACE_BUCKET?: R2Bucket;
  FILES_BUCKET?: R2Bucket;
  /** Memory store content bucket (Anthropic Managed Agents Memory model).
   *  Each memory keyed `<store_id>/<memory_path>`. R2 Event Notifications
   *  on this bucket route to the memory-events queue (see MEMORY_QUEUE).
   *  Mounted into agent sandboxes per attached store via
   *  sandbox.mountBucket(..., { prefix: "/<store_id>/", readOnly?: true }). */
  MEMORY_BUCKET?: R2Bucket;
  /** Optional producer binding for the memory-events queue. The queue is
   *  primarily fed by R2 Event Notifications (configured out-of-band via
   *  `wrangler r2 bucket notification create`); this binding only exists
   *  if some code path needs to enqueue messages directly (none today). */
  MEMORY_QUEUE?: Queue<R2EventMessage>;
  HOST_TOOL_QUEUE?: Queue<HostToolQueueMessage>;
  /** Optional Cloudflare Queue for stateless LLM Brain execution outside `SessionDO`. */
  HOST_BRAIN_QUEUE?: Queue<HostBrainQueueMessage>;
  /** Optional Cloudflare Queue for session-execution wakeup delivery & recovery (#589). */
  SESSION_WAKEUP_QUEUE?: Queue<SessionExecutionWakeupQueueMessage>;
  /** Optional Cloudflare session backend selector: `"do"` (default) or `"stateless"`. */
  OMA_CF_SESSION_BACKEND?: string;
  /** Optional Cloudflare Hyperdrive binding for PostgreSQL stateless runtime state. */
  HYPERDRIVE?: { readonly connectionString: string };
  /** Optional direct PostgreSQL URL for Cloudflare stateless Workers outside Hyperdrive. */
  STATELESS_DATABASE_URL?: string;
  /** Optional shared Bearer secret guarding `/__internal/stateless/*` endpoints. */
  STATELESS_INTERNAL_SECRET?: string;
  OPENMA_WORK_RUNNER_COMMAND?: string;
  // Cloudflare Browser Rendering — only bound on agent worker (sandbox-default)
  BROWSER?: Fetcher;
  AI?: Ai;
  ASSETS?: { fetch: (req: Request) => Promise<Response> };
  /** Analytics Engine binding for structured error/event metrics. Optional —
   *  observability writes degrade to no-op when absent (dev / tests). See
   *  packages/shared/src/metrics.ts for the schema convention. */
  ANALYTICS?: AnalyticsEngineDataset;
  /** CF Workers Rate Limiting bindings — declared in wrangler.jsonc.
   *  Each one is a fixed-window counter keyed by .limit({ key }). Period
   *  must be 10 or 60 seconds; tune limits in wrangler config. */
  RL_AUTH_IP?: RateLimit;
  RL_AUTH_SEND_IP?: RateLimit;
  RL_AUTH_SEND_EMAIL?: RateLimit;
  RL_API_USER_WRITE?: RateLimit;
  RL_API_USER_READ?: RateLimit;
  RL_SESSIONS_TENANT?: RateLimit;
  /** Per-tenant cap on R2-writing endpoints (POST /v1/files,
   *  POST /v1/skills/:id/versions). Soft-passes when absent. */
  RL_UPLOAD_TENANT?: RateLimit;
  /** Daily session-creation budget per tenant. KV-backed counter — see
   *  apps/main/src/quotas.ts. The number is the cap; absent or "0" =
   *  feature off (OSS-friendly). Counter key auto-expires next day. */
  SESSION_DAILY_CAP_PER_TENANT?: number;
  /** Optional JSON virtual-unit pricing catalog (`VirtualUnitPricingCatalog`)
   *  for white-box spend calculation alongside model list prices. */
  OMA_VIRTUAL_UNIT_PRICES?: string;
  /** Optional JSON workspace budget/quota policy (`WorkspaceQuotaPolicy`).
   *  Unset → admit-all with zero overhead. */
  OMA_WORKSPACE_QUOTA?: string;
  /** Error mode if reading workspace usage fails during quota admission:
   *  "fail_open" (default) or "fail_closed" (503). */
  OMA_WORKSPACE_QUOTA_ON_ERROR?: string;
  /** Single-upload body size cap in bytes for POST /v1/files and
   *  POST /v1/skills/:id/versions. Default 25MB if unset. */
  UPLOAD_MAX_BYTES?: number;
  /** Cloudflare Turnstile public site key. Surfaced to the Console via
   *  /auth-info; the Login page renders the widget when this is present
   *  and skips it (insecure!) when absent. Per CF, this is public —
   *  domain-bound, no secret. */
  TURNSTILE_SITE_KEY?: string;
  /** Cloudflare Turnstile secret key (wrangler secret put). The /auth/*
   *  middleware verifies tokens against CF's siteverify with this. When
   *  absent the middleware soft-passes — used during the brief window
   *  between deploying the code and provisioning the secret. */
  TURNSTILE_SECRET_KEY?: string;
  API_KEY: string;
  BETTER_AUTH_SECRET: string;
  /** When set, the better-auth session cookie is scoped to this domain
   *  (leading dot for cross-subdomain). Typical value on hosted:
   *  ".openma.ai" so app.openma.ai's auth cookie is also visible from
   *  the apex landing site. Self-hosters can leave unset for default
   *  per-host scoping. */
  AUTH_COOKIE_DOMAIN?: string;
  AUTH_COOKIE_NAME?: string;
  /** "1" requires email verification (needs SEND_EMAIL); "0" disables the
   * gate. Unset preserves verification with SEND_EMAIL, otherwise disables it. */
  AUTH_REQUIRE_EMAIL_VERIFY?: string;
  /** "1" stops every sign-in method from creating users; existing users still
   * sign in. "0" or unset keeps sign-up open. */
  AUTH_DISABLE_SIGN_UP?: string;
  /** From header for auth emails (OTP / verification / reset) sent via
   *  SEND_EMAIL, e.g. "openma <noreply@openma.ai>". The domain must be
   *  onboarded to Cloudflare Email Sending. Defaults to
   *  "openma <noreply@openma.ai>" when unset. */
  EMAIL_FROM?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Better Auth GitHub sign-in app credentials. These are intentionally
   *  separate from GITHUB_OAUTH_* below, which belong to tenant-installed
   *  GitHub integrations rather than console account sign-in. */
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  // Pre-registered OAuth client_id/secret per provider, for MCP servers
  // whose authorization server doesn't expose a working DCR endpoint.
  // Operator workflow: register an OAuth App with the provider, set
  // callback URL to ${baseUrl}/v1/oma/oauth/callback, copy the credentials
  // here. Without these, /v1/oma/oauth/authorize returns 501 with a remediation.
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  FEISHU_OAUTH_CLIENT_ID?: string;
  FEISHU_OAUTH_CLIENT_SECRET?: string;
  LARK_OAUTH_CLIENT_ID?: string;
  LARK_OAUTH_CLIENT_SECRET?: string;
  ASANA_OAUTH_CLIENT_ID?: string;
  ASANA_OAUTH_CLIENT_SECRET?: string;
  CLICKUP_OAUTH_CLIENT_ID?: string;
  CLICKUP_OAUTH_CLIENT_SECRET?: string;
  SLACK_OAUTH_CLIENT_ID?: string;
  SLACK_OAUTH_CLIENT_SECRET?: string;
  /** Default model_id handle for agents that omit `model`. It names a
   *  workspace model card; there is no platform model key. */
  ANTHROPIC_MODEL?: string;
  /** Dream pipeline curator mode override. `"dedup"` uses a deterministic
   *  no-network curator for tests and offline development. */
  DREAM_CURATOR_MODE?: string;
  /** Killswitch for the LLM full-body logging middleware (Part B of the
   *  dual-table refactor). When set to "1", apps/agent skips the
   *  per-step R2 PUT entirely AND drops `body_r2_key` from
   *  span.model_request_end events. Any other value (including unset)
   *  enables capture. Tenant-scoped opt-out is a future
   *  (TODO(llm-logging): add per-tenant flag in tenant config). */
  LLM_LOGS_DISABLED?: string;
  TAVILY_API_KEY?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  GITHUB_TOKEN?: string;
  GITHUB_REPO?: string;
  KV_NAMESPACE_ID?: string;
  RATE_LIMIT_WRITE?: number;
  RATE_LIMIT_READ?: number;
  // Shared with apps/integrations gateway. Gates /v1/oma/internal/* endpoints.
  // Must match INTEGRATIONS_INTERNAL_SECRET on the integrations worker.
  INTEGRATIONS_INTERNAL_SECRET?: string;
  // Gates /v1/oma/internal/usage_events read+ack (raw usage export).
  // Self-host deployments leave it unset and the endpoint returns 503.
  // NOTE: name retained temporarily — openma-hosted reconcile still
  // authenticates with this bearer; rename + hosted companion change
  // are a follow-up (do not drop while hosted depends on it).
  BILLING_INTERNAL_SECRET?: string;
  // Optional generic admission hook (service binding / WorkerEntrypoint RPC)
  // consulted before new turns, session-thread starts and hosted model
  // requests on existing Sessions. Unbound → everything is admitted. The
  // hook owns the deny status and body. See ./session-admission.ts.
  SESSION_ADMISSION?: import("./session-admission").SessionAdmissionHook;
  // Service binding to apps/integrations for proxying install initiation
  // calls from the Console (single-origin, no CORS).
  INTEGRATIONS?: Fetcher;
  // WorkerEntrypoint RPC binding from the agent worker to the main worker's
  // McpProxyRpc class — see apps/main/src/index.ts. Cloud agents call
  // `env.MAIN_MCP.mcpForward({tenantId, sessionId, serverName, ...})` so
  // vault credential lookup + token injection happen in main where the
  // secrets already live, never in the agent's DO. Optional because main
  // worker doesn't have this binding (it's the target, not a caller).
  //
  // `credentialEgress` is the sandbox-side equivalent: any HTTPS request
  // the cloud agent's container makes is intercepted by oma-sandbox.ts
  // and routed through here for vault-credential injection by hostname
  // match. Same "credentials only ever live in main" property.
  MAIN_MCP?: {
    resolveManagedSessionInputs(opts: {
      tenantId: string;
      sessionId: string;
    }): Promise<
      | {
          type: "found";
          session: {
            id: string;
            environmentId: string;
            sandboxMode?: "none" | "sandbox";
            metadata: Readonly<Record<string, string>>;
            resources: readonly (Readonly<Record<string, unknown>> & { type: string })[];
          };
        }
      | { type: "not_found" }
    >;
    /** CLI placeholder env for a v1 managed Session; `not_found` for others. */
    resolveManagedCapCliEnvironment(opts: {
      tenantId: string;
      sessionId: string;
    }): Promise<
      | { type: "found"; env: Record<string, string> }
      | { type: "not_found" }
    >;
    downloadManagedSessionFile(opts: {
      tenantId: string;
      sessionId: string;
      fileId: string;
    }): Promise<
      | {
          type: "found";
          content: Uint8Array;
          filename?: string;
          mimeType: string;
        }
      | { type: "not_found" }
    >;
    materializeManagedMemorySnapshot(opts: {
      tenantId: string;
      sessionId: string;
      memoryStoreId: string;
      access: "read_only" | "read_write";
      runtimeGeneration?: string;
    }): Promise<
      | { type: "found"; mountStoreId: string }
      | { type: "not_found" }
    >;
    synchronizeManagedMemorySnapshots(opts: {
      tenantId: string;
      sessionId: string;
      runtimeGeneration: string;
      executionFence: {
        executionId: string;
        workspaceId: string;
        sessionId: string;
        attemptId: string;
        ownerId: string;
        generation: number;
        expiresAt: string;
      };
    }): Promise<
      | {
          type: "synchronized";
          created: number;
          updated: number;
          deleted: number;
          conflicts: Array<{
            memoryStoreId: string;
            path: string;
            reason: "changed_both";
          }>;
          recoveredWipes: string[];
        }
      | { type: "not_found" }
      | { type: "fence_lost" }
    >;
    /** A sandbox token (#561) for an execution attempt, appended to it;
     * SessionDO shares one per attempt (attemptSandboxTokens).
     * `harness` (the agent's harness name) fixes its scope. */
    /** Typed transport on the SAME authority RPC. Callers request it explicitly
     * during rollout; server returns failures as values, caller throws locally. */
    issueSandboxToken?(opts: SandboxTokenIssueRequest & { resultFormat: "typed" }): Promise<SandboxTokenIssueResult>;
    /** @deprecated Raw throwing RPC; migrate both server/caller to typed mode. */
    issueSandboxToken?(opts: {
      tenantId: string;
      sessionId: string;
      attempt: { workspaceId: string; sessionId: string; executionId: string; attemptId: string; ownerId: string; generation: number };
      harness: string | null;
    }): Promise<string>;
    /** ACP model / MCP channels over the SAME attempt token. Expected server
     * failures are values; the caller throws locally, without fallback. */
    managedAcpExecutionChannels?(opts: ManagedAcpExecutionChannelsRequest & { resultFormat: "typed" }): Promise<ManagedAcpExecutionChannelsResult>;
    /** @deprecated Raw throwing RPC; migrate both server/caller to typed mode. */
    managedAcpExecutionChannels?(opts: ManagedAcpExecutionChannelsRequest): Promise<ManagedAcpExecutionChannels>;
    resolveManagedSkillVersion?(opts: {
      tenantId: string;
      skillId: string;
      requestedVersion: string;
    }): Promise<
      | {
          type: "found";
          version: string;
          name: string;
          archive: Uint8Array;
        }
      | { type: "not_found" }
    >;
    /** Agents API artifact publication after a committed terminal; the
     *  callbacks read the DO's sandbox `/workspace/outputs`. */
    publishManagedSessionArtifacts?(opts: {
      tenantId: string;
      sessionId: string;
      executionFence: {
        executionId: string;
        workspaceId: string;
        sessionId: string;
        attemptId: string;
        ownerId: string;
        generation: number;
        expiresAt: string;
      };
      outputManifest: () => Promise<string>;
      readOutput: (path: string) => Promise<Uint8Array>;
    }): Promise<{ type: "published" } | { type: "not_found" }>;
    managedSessionCanonicalEvents(opts: { workspaceId: string; sessionId: string }): Promise<import("./index").SessionEvent[]>;
    managedSessionEventProduced(opts: {
      workspaceId: string;
      sessionId: string;
      event: string;
      executionFence?: unknown;
    }): Promise<
      | { type: "execution_fence_lost" }
      | { type: "recorded" }
      | { type: "ignored" }
      | { type: "not_found" }
      | { type: "version_conflict" }
    >;
    /** Stamp queued accepted inputs once processing finishes; same ids. */
    managedSessionEventsMarkProcessed(opts: {
      workspaceId: string;
      sessionId: string;
      eventIds: string[];
      processedAt: string;
    consumedByExecutionId?: string;
    }): Promise<
      | { type: "marked"; events: unknown[] }
      | { type: "not_found" }
    >;
    mcpForward(opts: {
      tenantId: string;
      sessionId: string;
      serverName: string;
      method: string;
      headers: Record<string, string>;
      body: string | null;
    }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
    credentialEgress(scope: {
      tenantId: string; sessionId: string;
      /** The outbound binding's sandbox token (#561), as its digest (sandboxTokenSha256). None: denied (401). */
      tokenSha256?: string;
    }, action: "resolve" | "forward", request: Request): Promise<Response>;
    /**
     * Per-repo GitHub credential lookup for the network-layer proxy
     * (oma-sandbox.ts githubAuthHandler). Returns the picked token +
     * scheme for the request URL, or null when no github_repository
     * resource is attached to the session. See lib/github-creds.ts in
     * apps/main for the picking rule.
     */
    lookupGithubCredential(opts: {
      tenantId: string;
      sessionId: string;
      hostname: string;
      pathname: string;
      /** The outbound binding's sandbox token digest; none / not current: null. */
      tokenSha256?: string;
    }): Promise<{ scheme: "Basic" | "Bearer"; token: string; slug: string } | null>;
    /**
     * Transparent HTTP proxy for the cloud agent's MCP traffic. Agent
     * worker hands the official MCP HTTP adapter a custom fetch that calls
     * `env.MAIN_MCP.fetch(req)` with three metadata headers
     * (`x-oma-tenant`, `x-oma-session`, `x-oma-mcp-server`); main worker
     * resolves the vault credential, replaces the Authorization header,
     * strips the metadata, and forwards to the upstream. Body / headers
     * / status / Mcp-Session-Id stream through both ways unchanged, so
     * the official SDK owns the protocol details (Streamable-HTTP session ids,
     * SSE responses, retries) and a server-side spec change can't break
     * us. Vault credentials still only live in main.
     */
    fetch(request: Request): Promise<Response>;
  };
  // Public URL of the integrations gateway (used to build redirect URLs to
  // OAuth callbacks etc. when the gateway is on a different host).
  INTEGRATIONS_PUBLIC_URL?: string;
  /** Comma-separated origins a Console runs on besides this worker's own;
   * MCP OAuth only returns to (and reports to) those origins. */
  CONSOLE_ORIGINS?: string;
  // Used by integrations subsystem to sign tokens at rest. Gateway's value.
  PLATFORM_ROOT_SECRET?: string;
  /** Optional organization-level Managed Agents webhook wake-up endpoint.
   * Polling remains authoritative when unset or delivery fails. */
  OMA_MANAGED_AGENTS_WEBHOOK_URL?: string;
  OMA_MANAGED_AGENTS_WEBHOOK_SIGNING_KEY?: string;
  OMA_MANAGED_AGENTS_ORGANIZATION_ID?: string;
  // Killswitch for per-tenant D1 routing. Unset / "true" / anything else =
  // routing enabled (the default — uses tenant_shard meta table). Set to
  // "false" or "0" to roll back to the shared-MAIN_DB provider without
  // redeploying code. Implemented in
  // packages/services/src/index.ts buildCfTenantDbProvider.
  PER_TENANT_DB_ENABLED?: string;
  // Per-store backend selection. JSON object mapping store key (e.g.
  // "agents", "sessions") to backend name ("cf" | "pg" | "memory"). Missing
  // entries default to "cf". Lets a deployment route a single store to a
  // self-hosted Postgres without touching service or route code — the
  // adapter layer is the only thing that changes.
  // Example: STORE_BACKENDS={"agents":"pg","sessions":"cf"}
  STORE_BACKENDS?: string;
  // Postgres connection string used by any pg-backed store. On Cloudflare
  // Workers, point this at a Hyperdrive connection string for production;
  // direct DSN works in local dev / Node deployments.
  DATABASE_URL?: string;
  /** Service binding from per-env sandbox workers back to the main worker. */
  MAIN?: Fetcher;
  /**
   * R2 S3 API credentials for sandbox containers to mount R2 buckets via
   * S3FS-FUSE (sandbox SDK's `RemoteMountBucketOptions`). When all three
   * are present, the sandbox uses FUSE mode (writes flow synchronously
   * over the S3 API and trigger R2 Event Notifications). When absent,
   * mountBucket falls back to `localBucket: true` — fine for `wrangler
   * dev`, but writes silently don't persist to R2 in production.
   *
   * R2 binding (e.g. `MEMORY_BUCKET`) is Worker-only; it can't be reached
   * from inside the sandbox container. These keys give the container
   * direct S3 access. Mint via CF Dashboard → R2 → Manage R2 API Tokens.
   */
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_ENDPOINT?: string;
  /**
   * Resolved bucket NAMES per environment — needed when mounting via FUSE
   * because the S3 API takes the actual bucket name (not the binding name).
   * Set via `vars` in wrangler.jsonc; overridden in env.staging.
   *   prod:    "managed-agents-memory"
   *   staging: "managed-agents-memory-staging"
   */
  MEMORY_BUCKET_NAME?: string;
  WORKSPACE_BUCKET_NAME?: string;
  /**
   * Milliseconds without a Durable Object request before OmaSandbox
   * snapshots a changed /workspace and stops its container. Default 300000.
   */
  SANDBOX_IDLE_TIMEOUT_MS?: string;
  /**
   * BACKUP_BUCKET_NAME (also CLOUDFLARE_ACCOUNT_ID above) are required by
   * @cloudflare/sandbox createBackup() in production mode — the SDK
   * mints R2 presigned URLs to upload the squashfs and needs both to
   * construct the URL. Without them createBackup throws
   * InvalidBackupConfigError. See sandbox.ts createWorkspaceBackup.
   */
  BACKUP_BUCKET_NAME?: string;
  /** Sandbox provider for Sessions: "cloudflare" (default) or "e2b". */
  SANDBOX_ADAPTER?: string;
  /** E2B API key (secret) and template name/id, for SANDBOX_ADAPTER=e2b. */
  E2B_API_KEY?: string;
  E2B_TEMPLATE?: string;
  /** Optional E2B-compatible domain. */
  E2B_DOMAIN?: string;
  /** E2B continuous-run cap of the account plan in ms (Hobby 3600000, Pro
   *  86400000). Required when SANDBOX_ADAPTER=e2b; no default. */
  E2B_MAX_LIFETIME_MS?: string;
  /** Files bucket S3 key and bucket name for Cloudflare Sandbox `mountBucket`
   *  output mounts (set together with R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY,
   *  or omit R2_FILES_* to reuse R2_ACCESS_KEY_ID across both buckets). Not
   *  used by SANDBOX_ADAPTER=e2b, which never passes R2/S3 credentials into
   *  sandboxes. */
  R2_FILES_ACCESS_KEY_ID?: string;
  R2_FILES_SECRET_ACCESS_KEY?: string;
  FILES_BUCKET_NAME?: string;
  /** Optional control-plane File API origin for SANDBOX_ADAPTER=e2b unified
   *  sandbox-token (`rclone-oma`) mounts. When unset, E2B uses control-plane
   *  copy sync over the Worker R2 bindings. */
  OMA_STORAGE_GATEWAY_ENDPOINT?: string;
  /** Public HTTPS origin of the control plane; the E2B Vault relay calls
   *  <PUBLIC_BASE_URL>/v1/oma/egress. */
  PUBLIC_BASE_URL?: string;
}

/**
 * Cloudflare R2 Event Notification message body. R2 publishes one of these
 * per object mutation when the bucket is wired to a Queue via
 * `wrangler r2 bucket notification create <bucket> --event-type ... --queue ...`.
 * The shape mirrors the public R2 events spec; if/when @cloudflare/workers-types
 * exports an official type for this, switch to it.
 */
export interface HostToolQueueMessage {
  kind?: "host_tool";
  workspaceId: string;
  sessionId: string;
  doNameKind: "scoped" | "legacy";
  sandboxId?: string;
  requestId?: string;
  sessionThreadId?: string;
}

export interface HostBrainQueueMessage {
  kind: "host_brain";
  workspaceId: string;
  sessionId: string;
  threadId: string;
  doNameKind: "scoped" | "legacy";
  sandboxId?: string;
  continuationsOnly?: boolean;
}

export interface SessionExecutionWakeupQueueMessage {
  readonly kind?: "session_execution_wakeup";
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly executionId?: string;
  readonly laneId?: string;
  readonly reason:
    | "event_admitted"
    | "custom_tool_result"
    | "tool_confirmation"
    | "bootstrap"
    | "reconcile"
    | "redelivery"
    | "lease_retry"
    | "handoff"
    | "interrupt";
  readonly enqueuedAt: string;
}

export interface R2EventMessage {
  account: string;
  action:
    | "PutObject"
    | "CopyObject"
    | "CompleteMultipartUpload"
    | "DeleteObject"
    | "LifecycleDeletion";
  bucket: string;
  object: {
    key: string;
    size?: number;
    eTag?: string;
    version?: string;
  };
  /** Optional producer attribution for direct queue messages. */
  actor?: {
    type: "api_key" | "user" | "agent_session" | "system";
    id: string;
  };
  eventTime: string;
  copySource?: { bucket: string; object: string };
}
