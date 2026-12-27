// The control plane's settings contract: plain values only (paths, ports,
// limits, credentials). A distribution builds a NodeConfig however it likes —
// the OMA default parses the environment once in
// @open-managed-agents/main-node/config (loadNodeConfig) — and hands it to
// createNodeControlPlane() inside NodeComponents. The control plane never
// reads the environment itself.

import type { McpOAuthPresetClient, McpOAuthPresetKey } from "@open-managed-agents/managed-agents-adapters-http";
import {
  parseVirtualUnitPricingCatalog,
  parseWorkspaceQuotaPolicy,
  serializeWorkspaceQuotaPolicyForDiagnostics,
  type VirtualUnitPricingCatalog,
  type WorkspaceQuotaPolicy,
} from "@open-managed-agents/domain/usage-pricing";
import type { SandboxImageCatalog } from "@open-managed-agents/sandbox";

import type { NodeRole } from "./lib/node-role-layers.js";

export type { NodeRole, NodeRoleCapabilities } from "./lib/node-role-layers.js";
export { NODE_ROLES, parseNodeRole, resolveNodeRoleCapabilities } from "./lib/node-role-layers.js";
export {
  parseVirtualUnitPricingCatalog,
  parseWorkspaceQuotaPolicy,
  type VirtualUnitPricingCatalog,
  type WorkspaceQuotaPolicy,
};

export type NodeEnvironment = Readonly<Record<string, string | undefined>>;

export type NodeProcessMode = "standalone" | "serverless";

/**
 * How live Session events reach SSE subscribers attached to other replicas.
 *
 *  - `memory`:   in-process only. Correct for a single replica (SQLite).
 *  - `pg-notify`: Postgres LISTEN/NOTIFY for the legacy `/v1/oma` stream,
 *                plus SQL tailing for the official `/v1/sessions` stream.
 *  - `sql-poll`: SQL tailing for both streams. Works on any shared SQL
 *                database; the default for MySQL.
 */
export type RealtimeFanoutMode = "memory" | "pg-notify" | "sql-poll";

export interface RealtimeFanoutConfig {
  mode: RealtimeFanoutMode;
  pollIntervalMs: number;
}

/**
 * How session-execution wakeups reach Node workers (#589).
 *
 *  - `auto`:     `memory` on single-replica SQLite/in-process realtime,
 *                `sql` on shared SQL (PostgreSQL/MySQL) or replicated realtime.
 *                If `components.sessionWakeupQueue` is injected, native queue
 *                mode is selected automatically.
 *  - `memory`:   in-process `Queue<SessionExecutionWakeupMessage>` (zero 1s
 *                execution-table polling on idle workers).
 *  - `sql`:      durable `queue_messages` table fallback across PG/MySQL/SQLite.
 *  - `external`: requires an injected `components.sessionWakeupQueue` broker
 *                adapter; fails closed at startup if omitted.
 *  - `poll`:     legacy 1s `managed_session_executions` worker polling fallback.
 */
export type SessionWakeupQueueMode = "auto" | "memory" | "sql" | "external" | "poll";

export interface SessionWakeupQueueConfig {
  mode: SessionWakeupQueueMode;
  /** Bounded outbox publisher / reconciler interval in ms (default 15_000). */
  reconcileIntervalMs: number;
  /** Max executions published per bounded outbox scan (default 50). */
  reconcileBatchSize: number;
  /** SQL queue adapter poll cadence in ms (default 250). */
  sqlPollIntervalMs: number;
  /** SQL queue adapter visibility lease timeout in ms (default 60_000). */
  visibilityTimeoutMs: number;
  /** Max delivery attempts before dead-lettering (default 5). */
  maxRetries: number;
}

export type DatabaseConfig =
  | { kind: "sqlite"; path: string }
  | { kind: "postgres"; url: string }
  | { kind: "mysql"; url: string };

export type BlobBackendConfig =
  | { kind: "localfs"; dir: string }
  | {
      kind: "s3";
      endpoint: string;
      bucket: string;
      accessKey: string;
      secretKey: string;
      region: string;
      prefix?: string;
      forcePathStyle?: boolean;
      requestChecksumCalculation?: "WHEN_REQUIRED" | "WHEN_SUPPORTED";
      conditionalCreate?: "if-none-match" | "oss-forbid-overwrite";
    };

export interface NodeUsageConfig {
  /**
   * OMA_VIRTUAL_UNIT_PRICES: optional operator virtual-unit pricing catalog
   * (deterministic integer picodollars).
   */
  virtualUnitPricing?: VirtualUnitPricingCatalog;
  /**
   * OMA_WORKSPACE_QUOTA: optional per-workspace budget/quota policy.
   * Absent: admit-all with zero storage reads.
   */
  workspaceQuota?: WorkspaceQuotaPolicy;
  /**
   * OMA_WORKSPACE_QUOTA_ON_ERROR: `"fail_open"` (default) or `"fail_closed"`.
   */
  quotaOnError?: "fail_open" | "fail_closed";
}

export interface NodeConfig {
  processMode: NodeProcessMode;
  /** Composable runtime role (`OMA_ROLE`, ADR 0019). Defaults to `"all"`. */
  role?: NodeRole;
  database: DatabaseConfig;
  auth: {
    disabled: boolean;
    /** Better Auth's SQLite file; unused for Postgres/MySQL, which share the main database. */
    databasePath: string;
    /** Missing means "generate a per-process secret and warn", as before. */
    secret: string | undefined;
    cookieDomain: string | undefined;
    requireEmailVerify: boolean;
    /** AUTH_DISABLE_SIGN_UP: existing users sign in, nobody can create an account. */
    disableSignUp?: boolean;
    google: { clientId: string | undefined; clientSecret: string | undefined };
    github: { clientId: string | undefined; clientSecret: string | undefined };
  };
  /** Root key for platform-owned ciphers (model cards, integrations). */
  platformRootSecret: string | undefined;
  blobs: {
    memory: BlobBackendConfig & { pollIntervalMs?: number };
    files: BlobBackendConfig;
  };
  /** MEMORY_QUEUE: "disabled" turns off the SQL-backed memory ingestion queue. */
  memoryQueue: "auto" | "disabled";
  /** SESSION_WAKEUP_QUEUE: queue-backed session execution wakeup configuration (#589). */
  sessionWakeupQueue?: SessionWakeupQueueConfig;
  realtime: RealtimeFanoutConfig;
  /** "model" curates with the Dream workspace's own model card; "dedup" is offline. */
  dreamCurator: "model" | "dedup";
  execution: {
    ownerId: string;
    concurrency: number;
    leaseTtlMs?: number;
    progressTimeoutMs?: number;
    reconcileIntervalMs?: number;
  };
  workspace: {
    strategy: "ephemeral" | "checkpoint_restore";
    /** Target between safe turn checkpoints; no fixed wall-clock RPO. */
    checkpointIntervalMs: number;
    /** Sandbox lease renewed while a turn runs; an idle sandbox lives this
     * long before the provider may reclaim it. Unset: provider default. */
    sandboxLeaseTtlMs?: number;
  };
  managedWebhooks: {
    url: string | undefined;
    signingKey: string | undefined;
    organizationId: string | undefined;
  };
  paths: { sandboxWorkdir: string; sessionOutputs: string };
  http: {
    /** Opt-in Kimi Hosted Agents P0 adapter at /kha/v1. */
    kimiKhaCompat?: boolean;
    host: string;
    port: number;
    publicBaseUrl: string | undefined;
    gatewayOrigin: string;
    consoleDir: string | undefined;
    /** CONSOLE_ORIGINS: origins a Console runs on besides this server's own.
     * MCP OAuth only returns to (and reports to) those origins. */
    consoleOrigins: string[];
    /** CONSOLE_BRANDING_DIR: branding.json plus the logo, favicon, and stylesheet it names. */
    brandingDir: string | undefined;
    metricsToken: string | undefined;
    /** Legacy static API key accepted alongside per-tenant keys. */
    apiKey: string | undefined;
    /** MATTER_URL + MATTER_PROXY_SECRET: the OpenMatter service the Console
     * reaches under `/matter/*`. Unset: `/matter/*` answers 404. */
    matter: { url: string; proxySecret: string } | undefined;
  };
  tunnels: { domainSuffix: string };
  skillSources: {
    /**
     * SKILL_SOURCES_ALLOW_HOSTS: hosts the control plane may fetch skill
     * sources from even when they resolve to private addresses (and over
     * plain http). Entries are host names, IP literals, or `*.example.com`.
     */
    allowHosts: string[];
  };
  integrationsInternalToken: string | undefined;
  /** `<PROVIDER>_OAUTH_CLIENT_ID` / `_SECRET`: OAuth clients for MCP servers
   * whose authorization server does not accept dynamic registration. */
  mcpOAuthPresets: Partial<Record<McpOAuthPresetKey, McpOAuthPresetClient>>;
  email: {
    host: string;
    port: number;
    secure: boolean;
    user: string | undefined;
    pass: string | undefined;
    fromAddress: string | undefined;
  } | null;
  feishuWsRunner: boolean;
  cron: {
    evalTick: string;
    memoryRetention: string;
    webhookEventsRetention: string;
    linearDispatch: string;
  };
  sandbox: {
    /**
     * The provider's own configuration namespace (SANDBOX_PROVIDER, E2B_*,
     * DAYTONA_*, …). Opaque to the control plane: it is handed to the
     * selected SandboxFactory, whose contract is env-shaped.
     */
    environment: NodeEnvironment;
    /**
     * SANDBOX_IMAGES: operator-curated images an Environment may select by
     * alias (`_oma.sandbox_image`). Absent or empty: only the provider
     * default (`SANDBOX_IMAGE`) exists and any selection is rejected.
     */
    images?: SandboxImageCatalog;
  };
  /** Optional white-box virtual-unit pricing and workspace quota admission settings. */
  usage?: NodeUsageConfig;
}

/**
 * The effective configuration with every secret removed, for startup logs
 * and diagnostics. Credentials inside URLs are masked; the sandbox provider's
 * namespace is dropped entirely because the control plane cannot know which
 * of its keys are secrets.
 */
export function redactNodeConfig(config: NodeConfig): Record<string, unknown> {
  const mask = (value: string | undefined): string | undefined => (value === undefined ? undefined : "***");
  const maskUrl = (url: string): string => {
    try {
      const parsed = new URL(url);
      if (parsed.password) parsed.password = "***";
      return parsed.toString();
    } catch {
      return "***";
    }
  };
  const blob = (backend: BlobBackendConfig & { pollIntervalMs?: number }) =>
    backend.kind === "localfs"
      ? backend
      : { ...backend, accessKey: mask(backend.accessKey), secretKey: mask(backend.secretKey) };
  const { sandbox: _sandbox, ...rest } = config;
  return {
    ...rest,
    database: config.database.kind === "sqlite" ? config.database : { ...config.database, url: maskUrl(config.database.url) },
    auth: {
      ...config.auth,
      secret: mask(config.auth.secret),
      google: { ...config.auth.google, clientSecret: mask(config.auth.google.clientSecret) },
      github: { ...config.auth.github, clientSecret: mask(config.auth.github.clientSecret) },
    },
    platformRootSecret: mask(config.platformRootSecret),
    blobs: { memory: blob(config.blobs.memory), files: blob(config.blobs.files) },
    managedWebhooks: { ...config.managedWebhooks, signingKey: mask(config.managedWebhooks.signingKey) },
    http: {
      ...config.http,
      metricsToken: mask(config.http.metricsToken),
      apiKey: mask(config.http.apiKey),
      matter: config.http.matter === undefined
        ? undefined
        : { url: maskUrl(config.http.matter.url), proxySecret: "***" },
    },
    integrationsInternalToken: mask(config.integrationsInternalToken),
    mcpOAuthPresets: Object.fromEntries(
      Object.entries(config.mcpOAuthPresets).map(([key, preset]) => [key, { clientId: preset!.clientId, clientSecret: "***" }]),
    ),
    email: config.email === null ? null : { ...config.email, pass: mask(config.email.pass) },
    ...(config.usage !== undefined && {
      usage: {
        ...(config.usage.virtualUnitPricing !== undefined && {
          virtualUnitPricing: config.usage.virtualUnitPricing,
        }),
        ...(config.usage.workspaceQuota !== undefined && {
          workspaceQuota: serializeWorkspaceQuotaPolicyForDiagnostics(config.usage.workspaceQuota),
        }),
        ...(config.usage.quotaOnError !== undefined && {
          quotaOnError: config.usage.quotaOnError,
        }),
      },
    }),
  };
}
