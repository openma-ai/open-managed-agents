/**
 * Public facade types for `@openma/server`.
 *
 * Self-contained over `@openma/core`, `hono`, and standard ES/Node types so
 * external consumers never see private internal monorepo packages or
 * optional driver/Cloudflare type packages.
 */

import type { Hono } from "hono";
import type {
  ManagedAgentsApplicationPorts,
  ManagedPlatformStores,
  SessionCreateAdmissionDecision,
  SessionCreateAdmissionInput,
  SessionCreateAdmissionLogger,
  SessionCreateAdmissionPort,
  SessionVaultAdmissionInput,
  VirtualUnitPricingCatalog,
  WorkspaceQuotaPolicy,
  WorkspaceUsageQuery,
  WorkspaceUsageSnapshot,
  WorkspaceUsageSourcePort,
} from "@openma/core";

// ─── App & Port Composition Kernel ────────────────────────────────────────

export interface PortToken<Port> {
  readonly name: string;
  readonly __port?: Port;
}

export interface AppPortBinding<Port = unknown> {
  token: PortToken<Port>;
  value: Port;
}

export interface AppModuleContext {
  port<Port>(token: PortToken<Port>): Port;
}

export interface AppModuleInstance {
  ports: ReadonlyArray<AppPortBinding<unknown>>;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
}

export interface AppModule {
  name: string;
  provides: readonly PortToken<unknown>[];
  requires?: readonly PortToken<unknown>[];
  setup(context: AppModuleContext): AppModuleInstance;
}

export interface CreateAppOptions {
  modules: readonly AppModule[];
}

export type AppStatus =
  | "created"
  | "starting"
  | "started"
  | "stopping"
  | "stopped"
  | "failed";

export interface App {
  readonly status: AppStatus;
  port<Port>(token: PortToken<Port>): Port;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type AppCompositionErrorCode =
  | "invalid_module"
  | "duplicate_module"
  | "duplicate_port"
  | "missing_port"
  | "undeclared_port_access"
  | "dependency_cycle"
  | "invalid_module_instance";

export interface AppCompositionError extends Error {
  readonly code: AppCompositionErrorCode;
}

export interface AppCompositionErrorConstructor {
  new (code: AppCompositionErrorCode, message: string): AppCompositionError;
  readonly prototype: AppCompositionError;
}

export interface AppLifecycleError extends Error {}

export interface AppLifecycleErrorConstructor {
  new (message: string, options?: ErrorOptions): AppLifecycleError;
  readonly prototype: AppLifecycleError;
}

export interface ProvidePortOptions {
  name?: string;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
}

export interface HttpClientPort {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface WorkspaceContextPort {
  workspaceId: string;
}

export interface ClockPort {
  now(): Date;
}

export interface IdGeneratorPort {
  next(namespace: string): string;
}

export type ManagedAgentsPortTokens = {
  [Name in keyof ManagedAgentsApplicationPorts]: PortToken<
    ManagedAgentsApplicationPorts[Name]
  >;
};

export interface CreateManagedAgentsAppOptions {
  modules: readonly AppModule[];
}

export interface ManagedAgentsApp extends App {
  readonly ports: ManagedAgentsApplicationPorts;
}

export type ManagedAgentsFeature = keyof ManagedAgentsApplicationPorts;
export type ManagedAgentsFeatureSetting = boolean | AppModule;
export type ManagedAgentsFeatures = {
  /** `core` is the default. `none` starts from an empty feature set. */
  preset?: "core" | "none";
} & Partial<Record<ManagedAgentsFeature, ManagedAgentsFeatureSetting>>;

// ─── Storage & Runtime Infrastructure Facade Contracts ────────────────────

export interface SqlExecMeta {
  changes: number;
  last_row_id?: number;
}

export interface SqlSelectResult<T> {
  results?: T[];
  meta?: SqlExecMeta;
}

export interface SqlRunResult<T = unknown> {
  results?: T[];
  meta: SqlExecMeta;
  success?: boolean;
}

export interface SqlStatement {
  bind(...params: unknown[]): SqlStatement;
  run<T = unknown>(): Promise<SqlRunResult<T>>;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<SqlSelectResult<T>>;
}

export interface SqlTransaction {
  prepare(sql: string): SqlStatement;
}

export interface SqlRowLockCapability {
  supported: boolean;
  engine: string;
  version: string;
  reason: string;
}

export interface SqlRowLockRunOptions {
  lockKey?: string;
}

export interface SqlRowLockTransactions {
  capability(tables: readonly string[]): Promise<SqlRowLockCapability>;
  run<T>(body: (transaction: SqlTransaction) => Promise<T>, options?: SqlRowLockRunOptions): Promise<T>;
}

export interface SqlClient {
  readonly rowLockTransactions?: SqlRowLockTransactions;
  prepare(sql: string): SqlStatement;
  batch<T = unknown>(stmts: SqlStatement[]): Promise<Array<SqlRunResult<T>>>;
  batchChecked?<T = unknown>(
    stmts: SqlStatement[],
    validate: (results: Array<SqlRunResult<T>>) => void,
  ): Promise<Array<SqlRunResult<T>>>;
  exec(sql: string): Promise<void>;
}

export type BlobBody =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | ReadableStream<Uint8Array>;

export interface BlobHttpMetadata {
  contentType?: string;
  contentEncoding?: string;
  contentDisposition?: string;
  contentLanguage?: string;
  cacheControl?: string;
}

export interface BlobMetadata {
  etag: string;
  size: number;
  httpMetadata?: BlobHttpMetadata;
  customMetadata?: Record<string, string>;
}

export interface BlobObject extends BlobMetadata {
  body: ReadableStream<Uint8Array>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
}

export type BlobPrecondition =
  | { type: "ifNoneMatch"; value: "*" }
  | { type: "ifMatch"; etag: string };

export interface BlobPutOptions {
  httpMetadata?: BlobHttpMetadata;
  customMetadata?: Record<string, string>;
  precondition?: BlobPrecondition;
}

export interface BlobStore {
  head(key: string): Promise<BlobMetadata | null>;
  get(key: string): Promise<BlobObject | null>;
  put(key: string, body: BlobBody, opts?: BlobPutOptions): Promise<BlobMetadata | null>;
  delete(key: string): Promise<void>;
}

export interface MemoryBlobReadResult {
  etag: string;
  size: number;
  text: string;
  actorMetadata?: { actor_type: string; actor_id: string };
}

export interface MemoryBlobStore {
  head(key: string): Promise<{ etag: string; size: number } | null>;
  getText(key: string): Promise<MemoryBlobReadResult | null>;
  list(prefix: string, cursor?: string): Promise<{ keys: string[]; nextCursor: string | null }>;
  put(
    key: string,
    body: string,
    opts?: {
      precondition?: BlobPrecondition;
      actorMetadata?: { actor_type: string; actor_id: string };
    },
  ): Promise<{ etag: string; size: number } | null>;
  delete(key: string): Promise<void>;
}

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  from?: string;
}

export interface EmailSender {
  send(msg: EmailMessage): Promise<void>;
}

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export type LogBindings = Record<string, unknown>;

export interface Logger {
  trace(objOrMsg: LogBindings | string, msg?: string): void;
  debug(objOrMsg: LogBindings | string, msg?: string): void;
  info(objOrMsg: LogBindings | string, msg?: string): void;
  warn(objOrMsg: LogBindings | string, msg?: string): void;
  error(objOrMsg: LogBindings | string, msg?: string): void;
  fatal(objOrMsg: LogBindings | string, msg?: string): void;
  child(bindings: LogBindings): Logger;
}

export interface PurposeCipher {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

export interface NodeSecrets {
  cipherFor(purpose: string): PurposeCipher;
}

// ─── Node Control Plane Config & Component Facade Contracts ───────────────

export type NodeEnvironment = Readonly<Record<string, string | undefined>>;
export type NodeProcessMode = "standalone" | "serverless";
export type NodeRole = "all" | "control-plane" | "brain" | "tool";
export type NodeDialect = "postgres" | "mysql" | "sqlite";
export type RealtimeFanoutMode = "memory" | "pg-notify" | "sql-poll";

export interface NodeRoleCapabilities {
  readonly role: NodeRole;
  readonly http: boolean;
  readonly brain: boolean;
  readonly tool: boolean;
  readonly scheduler: boolean;
}

export interface RealtimeFanoutConfig {
  mode: RealtimeFanoutMode;
  pollIntervalMs: number;
}

export type DatabaseConfig =
  | { kind: "sqlite"; path: string }
  | { kind: "postgres"; url: string }
  | { kind: "mysql"; url: string };

export interface S3Location {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
  prefix?: string;
  forcePathStyle?: boolean;
  requestChecksumCalculation?: "WHEN_REQUIRED" | "WHEN_SUPPORTED";
  conditionalCreate?: "if-none-match" | "oss-forbid-overwrite";
}

export type BlobBackendConfig =
  | { kind: "localfs"; dir: string }
  | ({ kind: "s3" } & S3Location);

export interface NodeUsageConfig {
  virtualUnitPricing?: VirtualUnitPricingCatalog;
  workspaceQuota?: WorkspaceQuotaPolicy;
  quotaOnError?: "fail_open" | "fail_closed";
}

export interface NodeConfig {
  processMode: NodeProcessMode;
  role?: NodeRole;
  database: DatabaseConfig;
  auth: {
    disabled: boolean;
    databasePath: string;
    secret: string | undefined;
    cookieDomain: string | undefined;
    requireEmailVerify: boolean;
    disableSignUp?: boolean;
    google: { clientId: string | undefined; clientSecret: string | undefined };
    github: { clientId: string | undefined; clientSecret: string | undefined };
  };
  platformRootSecret: string | undefined;
  blobs: {
    memory: BlobBackendConfig & { pollIntervalMs?: number };
    files: BlobBackendConfig;
  };
  memoryQueue: "auto" | "disabled";
  realtime: RealtimeFanoutConfig;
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
    checkpointIntervalMs: number;
    sandboxLeaseTtlMs?: number;
  };
  managedWebhooks: {
    url: string | undefined;
    signingKey: string | undefined;
    organizationId: string | undefined;
  };
  paths: { sandboxWorkdir: string; sessionOutputs: string };
  http: {
    kimiKhaCompat?: boolean;
    host: string;
    port: number;
    publicBaseUrl: string | undefined;
    gatewayOrigin: string;
    consoleDir: string | undefined;
    consoleOrigins: string[];
    brandingDir: string | undefined;
    metricsToken: string | undefined;
    apiKey: string | undefined;
    matter: { url: string; proxySecret: string } | undefined;
  };
  tunnels: { domainSuffix: string };
  skillSources: {
    allowHosts: string[];
  };
  integrationsInternalToken: string | undefined;
  mcpOAuthPresets: Readonly<Record<string, { clientId: string; clientSecret: string } | undefined>>;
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
    environment: NodeEnvironment;
    images?: Readonly<Record<string, unknown>>;
  };
  usage?: NodeUsageConfig;
}

export interface NodeConfigError extends TypeError {
  readonly problems: readonly string[];
}

export interface NodeConfigErrorConstructor {
  new (problems: readonly string[]): NodeConfigError;
  readonly prototype: NodeConfigError;
}

export interface NodeAuthDatabaseOptions {
  sqlitePath: string;
}

export interface NodeAuthDatabase {
  readonly database: unknown;
  readonly sql: SqlClient;
  stop?(): Promise<void>;
}

export interface NodeDatabase {
  readonly dialect: NodeDialect;
  readonly sql: SqlClient;
  readonly drizzle: unknown;
  readonly description: string;
  applyMigrations(migrationsFolder: string): Promise<void>;
  withMigrationLock?<T>(work: () => Promise<T>): Promise<T>;
  openAuthDatabase?(options: NodeAuthDatabaseOptions): Promise<NodeAuthDatabase>;
  stop?(): Promise<void>;
}

export interface OpenNodeDatabaseOptions {
  /** Apply the consolidated baseline migrations after connecting. Default true. */
  migrate?: boolean;
}

export interface NodeAuthSession {
  userId: string;
  email: string | null;
  name: string | null;
}

export interface SignInProviderInfo {
  id: string;
  label: string;
  kind: "oauth" | "oidc";
}

export interface NodeSignInMethods {
  emailPassword: boolean;
  oidc: SignInProviderInfo[];
}

export interface NodeAuth {
  description: string;
  signInMethods?: NodeSignInMethods;
  handler(request: Request): Promise<Response> | Response;
  resolveSession(headers: Headers): Promise<NodeAuthSession | null>;
  findUser(userId: string): Promise<{ name: string | null; email: string | null } | null>;
  stop?(): Promise<void>;
}

export interface OidcSignInProvider {
  providerId: string;
  label: string;
  clientId: string;
  clientSecret: string;
  discoveryUrl?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  scopes?: string[];
  pkce?: boolean;
}

export interface BetterAuthComponentOptions {
  config: Pick<NodeConfig, "auth" | "http">;
  database: NodeDatabase;
  email: EmailSender | null;
  onMissingSecret?: () => void;
  signIn?: {
    oidc?: readonly OidcSignInProvider[];
    emailPassword?: boolean;
  };
}

export interface MemoryBlobPollerContext {
  sql: SqlClient;
  sqlDialect: NodeDialect;
  memoryRepo: unknown;
  replicaId: string;
}

export interface MemoryBlobs {
  store: MemoryBlobStore;
  description: string;
  localDir?: string;
  s3?: S3Location & { pollIntervalMs: number };
  startPoller?(context: MemoryBlobPollerContext): Promise<{ stop: () => Promise<void> }>;
}

export interface FilesBlobs {
  store: BlobStore;
  description: string;
}

export interface NodeBlobs {
  memory: MemoryBlobs;
  files: FilesBlobs;
}

export interface EventWriter {
  closed: boolean;
  write(event: Record<string, unknown> & { seq?: number }): void;
  close(): void;
}

export interface EventStreamHubAttachOptions {
  afterSeq?: number;
}

export interface EventStreamHub {
  attach(
    sessionId: string,
    writer: EventWriter,
    options?: EventStreamHubAttachOptions,
  ): () => void;
  publish(sessionId: string, event: Record<string, unknown> & { seq?: number }): void;
  closeSession(sessionId: string): void;
}

export interface NodeRealtime {
  hub: EventStreamHub;
  replicaSync: { pollIntervalMs: number } | null;
  description: string;
  stop?(): Promise<void> | void;
}

export type NodePlatformStores = ManagedPlatformStores;

/**
 * Sandbox SDK v2 session adapter value passed into `NodeComponents`.
 * Opaque to callers that rely on `nodeDefaults()`; custom adapters satisfy the
 * Sandbox SDK v2 `SandboxAdapterPort` contract.
 */
export interface NodeSessionSandboxAdapter {
  readonly provider: string;
  readonly capabilities: Record<string, unknown>;
  create(input: Record<string, unknown>): Promise<unknown>;
  reconnect?(handle: unknown, input?: Record<string, unknown>): Promise<unknown>;
  pause?(handle: unknown): Promise<unknown>;
  resume?(handle: unknown): Promise<unknown>;
  destroy(handle: unknown): Promise<void>;
  snapshotEnvironment?(input: Record<string, unknown>): Promise<unknown>;
}

export interface NodeComponents {
  config: NodeConfig;
  database: NodeDatabase;
  secrets: NodeSecrets | null;
  auth: NodeAuth | null;
  email: EmailSender | null;
  sessionSandboxAdapter?: NodeSessionSandboxAdapter;
  realtime: NodeRealtime;
  blobs: NodeBlobs;
  /** Replace individual managed-platform stores; anything omitted is SQL-backed. */
  stores?: Partial<NodePlatformStores>;
  /**
   * Optional custom Session-create admission hook (e.g. hosted policy or
   * external quota/entitlement check). Composed after OSS request validation
   * and optional white-box workspace quota checks; omitted = admit-all.
   */
  sessionCreateAdmission?: SessionCreateAdmissionPort;
  /**
   * Optional custom workspace usage source for white-box quota admission.
   * Omitted = SQL-backed source over `managed_sessions` and `usage_events`.
   */
  workspaceUsageSource?: WorkspaceUsageSourcePort;
}

export type NodeComponentOverrides = Partial<Omit<NodeComponents, "config">>;

export type NodeControlPlaneCredential =
  | { type: "workspace" }
  | { type: "environment"; environmentId: string }
  | {
      type: "environment_work_session";
      environmentId: string;
      sessionId: string;
      workId: string;
      claimedAt: string;
      generation: number;
    };

export type NodeControlPlaneApp = Hono<{
  Variables: {
    tenant_id: string;
    user_id?: string;
    auth_credential?: NodeControlPlaneCredential;
  };
}>;

export interface NodeControlPlane {
  readonly app: NodeControlPlaneApp;
  readonly processMode: NodeProcessMode;
  readonly role: NodeRole;
  readonly capabilities: NodeRoleCapabilities;
  readonly backendDescription: string;
  readonly components: NodeComponents;
  readonly logger: Logger;
  fetch(request: Request): Response | Promise<Response>;
  start(): Promise<void>;
  stop(signal?: string): Promise<void>;
}

export interface ServeNodeControlPlaneOptions {
  host: string;
  port: number;
  signals?: { exit?: (code: number) => void };
}

export interface NodeServer {
  readonly address: { host: string; port: number };
  close(): Promise<void>;
}

// ─── White-Box Usage, Quota & Admission Facade Contracts ──────────────────

export type WorkspaceQuotaSourceErrorMode = "fail_open" | "fail_closed";

export interface WorkspaceQuotaAdmissionDependencies {
  policy: WorkspaceQuotaPolicy;
  usageSource: WorkspaceUsageSourcePort;
  virtualUnitPricing?: VirtualUnitPricingCatalog;
  clock: { now(): Date };
  logger?: SessionCreateAdmissionLogger;
  onSourceError?: WorkspaceQuotaSourceErrorMode;
}

export interface WorkspaceQuotaAdmission extends SessionCreateAdmissionPort {
  admit(input: SessionCreateAdmissionInput): Promise<SessionCreateAdmissionDecision>;
  admitVaultUpdate(input: SessionVaultAdmissionInput): Promise<SessionCreateAdmissionDecision>;
}

export interface WorkspaceQuotaAdmissionConstructor {
  new (
    next: SessionCreateAdmissionPort,
    dependencies: WorkspaceQuotaAdmissionDependencies,
  ): WorkspaceQuotaAdmission;
  readonly prototype: WorkspaceQuotaAdmission;
}

export interface MemoryWorkspaceUsageRecord {
  workspaceId: string;
  recordedAtMs: number;
  modelListCostPico?: bigint;
  virtualUnits?: Readonly<Record<string, number | bigint>>;
}

export interface MemoryWorkspaceUsageSource extends WorkspaceUsageSourcePort {
  record(entry: MemoryWorkspaceUsageRecord): void;
  clear(): void;
  readWorkspaceUsage(query: WorkspaceUsageQuery): Promise<WorkspaceUsageSnapshot>;
}

export interface MemoryWorkspaceUsageSourceConstructor {
  new (initial?: readonly MemoryWorkspaceUsageRecord[]): MemoryWorkspaceUsageSource;
  readonly prototype: MemoryWorkspaceUsageSource;
}

export interface SqlWorkspaceUsageSourceOptions {
  pageSize?: number;
  includeUsageEvents?: boolean;
}

export interface SqlWorkspaceUsageSource extends WorkspaceUsageSourcePort {
  readWorkspaceUsage(query: WorkspaceUsageQuery): Promise<WorkspaceUsageSnapshot>;
}

export interface SqlWorkspaceUsageSourceConstructor {
  new (client: SqlClient, options?: SqlWorkspaceUsageSourceOptions): SqlWorkspaceUsageSource;
  readonly prototype: SqlWorkspaceUsageSource;
}

export interface NodeWhiteBoxAdmissionDeps {
  sql?: SqlClient;
  usage?: NodeUsageConfig;
  workspaceUsageSource?: WorkspaceUsageSourcePort;
  customAdmission?: SessionCreateAdmissionPort;
  clock?: { now(): Date };
  logger?: Logger | SessionCreateAdmissionLogger;
}

// ─── Event Stream Hubs & Harness Registry ─────────────────────────────────

export interface InProcessEventStreamHubConstructor {
  new (): EventStreamHub;
  readonly prototype: EventStreamHub;
}

export interface SqlPollingEventStreamHubOptions {
  sql: SqlClient;
  pollIntervalMs?: number;
}

export interface SqlPollingEventStreamHub extends EventStreamHub {
  stop(): void;
}

export interface SqlPollingEventStreamHubConstructor {
  new (options: SqlPollingEventStreamHubOptions): SqlPollingEventStreamHub;
  readonly prototype: SqlPollingEventStreamHub;
}

export interface PgEventStreamHub extends EventStreamHub {
  stop(): Promise<void>;
}

export interface PgEventStreamHubConstructor {
  create(options: {
    dsn: string;
    fetchEventsAfter: (
      sessionId: string,
      afterSeq: number,
    ) => Promise<Array<Record<string, unknown> & { seq?: number }>>;
    channel?: string;
  }): Promise<PgEventStreamHub>;
}

export type HarnessExecutionPlacement = "sandbox" | "control-plane" | "external";

export interface HarnessDescriptor {
  readonly id: string;
  readonly label?: string;
  readonly description?: string;
  readonly placement?: HarnessExecutionPlacement;
  readonly [key: string]: unknown;
}

export interface HarnessCatalog {
  readonly defaultHarness: string;
  readonly harnesses: readonly HarnessDescriptor[];
}

export type HarnessFactory = () => {
  run(ctx: unknown): Promise<void>;
  dispose?(reason?: string): Promise<void>;
};
