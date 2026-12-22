/**
 * @openma/server — Server composition facade for Open Managed Agents.
 *
 * Install `@openma/core` + `@openma/server` to assemble a Node control plane,
 * compose modules over typed Port tokens, and plug in custom storage adapters,
 * white-box usage sources, or Session-create admission hooks without touching
 * private internal monorepo packages.
 *
 * Locked public surface: ADR 0020.
 */

import type {
  AgentStore,
  CredentialStore,
  DeploymentRunStore,
  DeploymentStore,
  DreamStore,
  EnvironmentStore,
  EnvironmentWorkStore,
  FileContentStore,
  FileStore,
  ManagedAgentsApplicationPorts,
  MemoryDocumentStore,
  MemoryStoreStore,
  NormalizedWorkspaceQuotaLimits,
  SessionCreateAdmissionPort,
  SessionEventLogStore,
  SessionResourceStore,
  SessionStore,
  SessionThreadEventStore,
  SessionThreadStore,
  SkillStore,
  TunnelStore,
  UserProfileStore,
  VaultStore,
  VirtualUnitPriceRule,
  VirtualUnitPricingCatalog,
  VirtualUnitUsageCostBreakdown,
  WellKnownVirtualUnit,
  WhiteBoxSpendSummary,
  WhiteBoxUsageSpendInput,
  WorkspaceQuotaDenyResponseConfig,
  WorkspaceQuotaEvaluation,
  WorkspaceQuotaLimits,
  WorkspaceQuotaPolicy,
  WorkspaceQuotaWindow,
  WorkspaceUsageSnapshot,
} from "@openma/core";

import type {
  App,
  AppCompositionErrorConstructor,
  AppLifecycleErrorConstructor,
  AppModule,
  AppPortBinding,
  BetterAuthComponentOptions,
  BlobBackendConfig,
  ClockPort,
  CreateAppOptions,
  CreateManagedAgentsAppOptions,
  DatabaseConfig,
  FilesBlobs,
  HarnessCatalog,
  HarnessDescriptor,
  HarnessFactory,
  HttpClientPort,
  IdGeneratorPort,
  InProcessEventStreamHubConstructor,
  ManagedAgentsApp,
  ManagedAgentsFeatures,
  ManagedAgentsPortTokens,
  MemoryBlobs,
  MemoryWorkspaceUsageSourceConstructor,
  NodeAuth,
  NodeComponentOverrides,
  NodeComponents,
  NodeConfig,
  NodeConfigErrorConstructor,
  NodeControlPlane,
  NodeDatabase,
  NodeEnvironment,
  NodeRealtime,
  NodeRole,
  NodeRoleCapabilities,
  NodeSecrets,
  NodeServer,
  NodeWhiteBoxAdmissionDeps,
  OpenNodeDatabaseOptions,
  PgEventStreamHubConstructor,
  PortToken,
  ProvidePortOptions,
  RealtimeFanoutConfig,
  ServeNodeControlPlaneOptions,
  SqlPollingEventStreamHubConstructor,
  SqlWorkspaceUsageSourceConstructor,
  WorkspaceContextPort,
  WorkspaceQuotaAdmissionConstructor,
} from "./types.js";
import * as runtime from "./runtime.js";

export type * from "./types.js";

// Convenience re-exports of the pure admit-all hooks from `@openma/core`.
export {
  admitAllSessionCreates,
  admitAllSessionWork,
} from "@openma/core";

// ─── App & Module / Port Binding API ──────────────────────────────────────

export const createApp: (options: CreateAppOptions) => App = runtime.createApp;
export const createPortToken: <Port>(name: string) => PortToken<Port> = runtime.createPortToken;
export const bindPort: <Port>(token: PortToken<Port>, value: Port) => AppPortBinding<Port> =
  runtime.bindPort;
export const providePort: <Port>(
  token: PortToken<Port>,
  value: Port,
  options?: ProvidePortOptions,
) => AppModule = runtime.providePort;
export const defineAppModule: <const Module extends AppModule>(module: Module) => Module =
  runtime.defineAppModule;
export const AppCompositionError: AppCompositionErrorConstructor = runtime.AppCompositionError;
export const AppLifecycleError: AppLifecycleErrorConstructor = runtime.AppLifecycleError;

export const clockPort: PortToken<ClockPort> = runtime.clockPort;
export const httpClientPort: PortToken<HttpClientPort> = runtime.httpClientPort;
export const idGeneratorPort: PortToken<IdGeneratorPort> = runtime.idGeneratorPort;
export const workspaceContextPort: PortToken<WorkspaceContextPort> = runtime.workspaceContextPort;

export const createManagedAgentsApp: (options: CreateManagedAgentsAppOptions) => ManagedAgentsApp =
  runtime.createManagedAgentsApp;
export const managedAgentsPortTokens: ManagedAgentsPortTokens = runtime.managedAgentsPortTokens;
export const managedAgentsApplicationPortsToken: PortToken<ManagedAgentsApplicationPorts> =
  runtime.managedAgentsApplicationPortsToken;
export const managedAgentsApplicationPortsModule: () => AppModule =
  runtime.managedAgentsApplicationPortsModule;
export const managedAgentsFeatureModules: (
  features: ManagedAgentsFeatures | false | undefined,
) => AppModule[] = runtime.managedAgentsFeatureModules;

export const agentStorePort: PortToken<AgentStore> = runtime.agentStorePort;
export const credentialStorePort: PortToken<CredentialStore> = runtime.credentialStorePort;
export const deploymentStorePort: PortToken<DeploymentStore> = runtime.deploymentStorePort;
export const deploymentRunStorePort: PortToken<DeploymentRunStore> = runtime.deploymentRunStorePort;
export const dreamStorePort: PortToken<DreamStore> = runtime.dreamStorePort;
export const environmentStorePort: PortToken<EnvironmentStore> = runtime.environmentStorePort;
export const environmentWorkStorePort: PortToken<EnvironmentWorkStore> =
  runtime.environmentWorkStorePort;
export const fileStorePort: PortToken<FileStore> = runtime.fileStorePort;
export const fileContentStorePort: PortToken<FileContentStore> = runtime.fileContentStorePort;
export const memoryStoreStorePort: PortToken<MemoryStoreStore> = runtime.memoryStoreStorePort;
export const memoryDocumentStorePort: PortToken<MemoryDocumentStore> =
  runtime.memoryDocumentStorePort;
export const sessionStorePort: PortToken<SessionStore> = runtime.sessionStorePort;
export const sessionEventStorePort: PortToken<SessionEventLogStore> = runtime.sessionEventStorePort;
export const sessionResourceStorePort: PortToken<SessionResourceStore> =
  runtime.sessionResourceStorePort;
export const sessionThreadStorePort: PortToken<SessionThreadStore> = runtime.sessionThreadStorePort;
export const sessionThreadEventStorePort: PortToken<SessionThreadEventStore> =
  runtime.sessionThreadEventStorePort;
export const sessionCreateAdmissionPort: PortToken<SessionCreateAdmissionPort> =
  runtime.sessionCreateAdmissionPort;
export const skillStorePort: PortToken<SkillStore> = runtime.skillStorePort;
export const tunnelStorePort: PortToken<TunnelStore> = runtime.tunnelStorePort;
export const userProfileStorePort: PortToken<UserProfileStore> = runtime.userProfileStorePort;
export const vaultStorePort: PortToken<VaultStore> = runtime.vaultStorePort;

// ─── Node Control Plane Composition Facade ────────────────────────────────

export const loadNodeConfig: (env: NodeEnvironment) => NodeConfig =
  runtime.loadNodeConfig as (env: NodeEnvironment) => NodeConfig;
export const redactNodeConfig: (config: NodeConfig) => Record<string, unknown> =
  runtime.redactNodeConfig as (config: NodeConfig) => Record<string, unknown>;
export const NodeConfigError: NodeConfigErrorConstructor = runtime.NodeConfigError;

export const nodeDefaults: (
  config: NodeConfig,
  overrides?: NodeComponentOverrides,
) => Promise<NodeComponents> = runtime.nodeDefaults as unknown as (
  config: NodeConfig,
  overrides?: NodeComponentOverrides,
) => Promise<NodeComponents>;

export const createNodeControlPlane: (components: NodeComponents) => Promise<NodeControlPlane> =
  runtime.createNodeControlPlane as unknown as (
    components: NodeComponents,
  ) => Promise<NodeControlPlane>;

export const serveNodeControlPlane: (
  controlPlane: NodeControlPlane,
  options: ServeNodeControlPlaneOptions,
) => Promise<NodeServer> = runtime.serveNodeControlPlane as unknown as (
  controlPlane: NodeControlPlane,
  options: ServeNodeControlPlaneOptions,
) => Promise<NodeServer>;

export const openNodeDatabase: (
  config: DatabaseConfig,
  options?: OpenNodeDatabaseOptions,
) => Promise<NodeDatabase> = runtime.openNodeDatabase as unknown as (
  config: DatabaseConfig,
  options?: OpenNodeDatabaseOptions,
) => Promise<NodeDatabase>;

export const migrateNodeDatabase: (database: NodeDatabase) => Promise<void> =
  runtime.migrateNodeDatabase as unknown as (database: NodeDatabase) => Promise<void>;

export const createNodeRealtime: (
  config: RealtimeFanoutConfig,
  database: NodeDatabase,
  options?: { postgresDsn?: string },
) => Promise<NodeRealtime> = runtime.createNodeRealtime as unknown as (
  config: RealtimeFanoutConfig,
  database: NodeDatabase,
  options?: { postgresDsn?: string },
) => Promise<NodeRealtime>;

export const createNodeSecrets: (rootSecret: string) => NodeSecrets = runtime.createNodeSecrets;

export const createFilesBlobs: (config: BlobBackendConfig) => FilesBlobs = runtime.createFilesBlobs;

export const createMemoryBlobs: (
  config: NodeConfig["blobs"]["memory"],
) => Promise<MemoryBlobs> = runtime.createMemoryBlobs as unknown as (
  config: NodeConfig["blobs"]["memory"],
) => Promise<MemoryBlobs>;

export const createBetterAuthComponent: (
  options: BetterAuthComponentOptions,
) => Promise<NodeAuth> = runtime.createBetterAuthComponent as unknown as (
  options: BetterAuthComponentOptions,
) => Promise<NodeAuth>;

export const createNodeWhiteBoxAdmission: (
  deps: NodeWhiteBoxAdmissionDeps,
) => SessionCreateAdmissionPort = runtime.createNodeWhiteBoxAdmission as unknown as (
  deps: NodeWhiteBoxAdmissionDeps,
) => SessionCreateAdmissionPort;

export const InProcessEventStreamHub: InProcessEventStreamHubConstructor =
  runtime.InProcessEventStreamHub as unknown as InProcessEventStreamHubConstructor;
export const SqlPollingEventStreamHub: SqlPollingEventStreamHubConstructor =
  runtime.SqlPollingEventStreamHub as unknown as SqlPollingEventStreamHubConstructor;
export const PgEventStreamHub: PgEventStreamHubConstructor =
  runtime.PgEventStreamHub as unknown as PgEventStreamHubConstructor;

export const NODE_ROLES: readonly NodeRole[] = runtime.NODE_ROLES;
export const parseNodeRole: (raw: string | undefined) => NodeRole = runtime.parseNodeRole;
export const resolveNodeRoleCapabilities: (role: NodeRole) => NodeRoleCapabilities =
  runtime.resolveNodeRoleCapabilities;

export const registerHarness: (
  id: string,
  factory: HarnessFactory,
  descriptor?: Partial<HarnessDescriptor>,
) => void = runtime.registerHarness as unknown as (
  id: string,
  factory: HarnessFactory,
  descriptor?: Partial<HarnessDescriptor>,
) => void;
export const setDefaultHarness: (id: string) => void = runtime.setDefaultHarness;
export const getHarnessCatalog: () => HarnessCatalog =
  runtime.getHarnessCatalog as unknown as () => HarnessCatalog;

// ─── White-Box Usage Pricing, Quota & Admission Helpers ───────────────────

export const WorkspaceQuotaAdmission: WorkspaceQuotaAdmissionConstructor =
  runtime.WorkspaceQuotaAdmission;
export const composeSessionCreateAdmissions: (
  ...admissions: readonly (SessionCreateAdmissionPort | undefined | null)[]
) => SessionCreateAdmissionPort = runtime.composeSessionCreateAdmissions;
export const MemoryWorkspaceUsageSource: MemoryWorkspaceUsageSourceConstructor =
  runtime.MemoryWorkspaceUsageSource;
export const SqlWorkspaceUsageSource: SqlWorkspaceUsageSourceConstructor =
  runtime.SqlWorkspaceUsageSource as unknown as SqlWorkspaceUsageSourceConstructor;
export const emptyWorkspaceUsageSnapshot: () => WorkspaceUsageSnapshot =
  runtime.emptyWorkspaceUsageSnapshot;

export const PICO_PER_USD: bigint = runtime.PICO_PER_USD;
export const WELL_KNOWN_VIRTUAL_UNITS: readonly WellKnownVirtualUnit[] =
  runtime.WELL_KNOWN_VIRTUAL_UNITS;
export const EMPTY_VIRTUAL_UNIT_PRICING_CATALOG: VirtualUnitPricingCatalog =
  runtime.EMPTY_VIRTUAL_UNIT_PRICING_CATALOG;
export const parseUsdToPico: (value: string) => bigint = runtime.parseUsdToPico;
export const parseUnsignedBigInt: (value: string | number | bigint, label?: string) => bigint =
  runtime.parseUnsignedBigInt;
export const formatPicoAsUsd: (pico: bigint) => string = runtime.formatPicoAsUsd;
export const virtualUnitCostPico: (
  quantity: number | bigint,
  rule: VirtualUnitPriceRule,
  unitLabel?: string,
) => bigint = runtime.virtualUnitCostPico;
export const calculateVirtualUnitUsageCost: (
  usage: Readonly<Record<string, number | bigint>>,
  catalog: VirtualUnitPricingCatalog | null | undefined,
) => VirtualUnitUsageCostBreakdown = runtime.calculateVirtualUnitUsageCost;
export const calculateWhiteBoxUsageSpend: (
  input: WhiteBoxUsageSpendInput,
) => WhiteBoxSpendSummary = runtime.calculateWhiteBoxUsageSpend;
export const parseVirtualUnitPricingCatalog: (
  raw: unknown,
  label?: string,
) => VirtualUnitPricingCatalog = runtime.parseVirtualUnitPricingCatalog;
export const parseWorkspaceQuotaPolicy: (raw: unknown, label?: string) => WorkspaceQuotaPolicy =
  runtime.parseWorkspaceQuotaPolicy;
export const normalizeWorkspaceQuotaLimits: (
  limits: WorkspaceQuotaLimits | null | undefined,
) => NormalizedWorkspaceQuotaLimits | null = runtime.normalizeWorkspaceQuotaLimits;
export const resolveEffectiveWorkspaceQuotaLimits: (
  policy: WorkspaceQuotaPolicy | null | undefined,
  workspaceId: string,
) => NormalizedWorkspaceQuotaLimits | null = runtime.resolveEffectiveWorkspaceQuotaLimits;
export const resolveQuotaWindowBounds: (
  window: WorkspaceQuotaWindow,
  now: Date,
) => { sinceMs?: number; untilMs?: number } = runtime.resolveQuotaWindowBounds;
export const evaluateWorkspaceQuota: (input: {
  modelListCostPico: bigint;
  virtualUnits: Readonly<Record<string, number | bigint>>;
  limits: NormalizedWorkspaceQuotaLimits;
  virtualUnitPricing?: VirtualUnitPricingCatalog | null;
  window?: WorkspaceQuotaWindow;
  denyResponse?: WorkspaceQuotaDenyResponseConfig;
}) => WorkspaceQuotaEvaluation = runtime.evaluateWorkspaceQuota;
export const serializeWorkspaceQuotaPolicyForDiagnostics: (
  policy: WorkspaceQuotaPolicy,
) => Record<string, unknown> = runtime.serializeWorkspaceQuotaPolicyForDiagnostics;
