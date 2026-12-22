/**
 * Internal implementation bridge. Bundled into `dist/runtime/` by `scripts/build.mjs`
 * and completely elided from published `.d.ts` declarations.
 */

export {
  AppCompositionError,
  AppLifecycleError,
  bindPort,
  createApp,
  createPortToken,
  defineAppModule,
  providePort,
} from "@open-managed-agents/app";
export {
  clockPort,
  httpClientPort,
  idGeneratorPort,
  workspaceContextPort,
} from "@open-managed-agents/app/capabilities";
export { managedAgentsFeatureModules } from "@open-managed-agents/app/features";
export {
  createManagedAgentsApp,
  managedAgentsApplicationPortsModule,
  managedAgentsApplicationPortsToken,
  managedAgentsPortTokens,
} from "@open-managed-agents/app/managed-agents";
export { agentStorePort } from "@open-managed-agents/app/modules/agents";
export { credentialStorePort } from "@open-managed-agents/app/modules/credentials";
export { deploymentRunStorePort } from "@open-managed-agents/app/modules/deployment-runs";
export { deploymentStorePort } from "@open-managed-agents/app/modules/deployments";
export { dreamStorePort } from "@open-managed-agents/app/modules/dreams";
export { environmentStorePort } from "@open-managed-agents/app/modules/environments";
export { environmentWorkStorePort } from "@open-managed-agents/app/modules/environment-work";
export {
  fileContentStorePort,
  fileStorePort,
} from "@open-managed-agents/app/modules/files";
export { memoryDocumentStorePort } from "@open-managed-agents/app/modules/memories";
export { memoryStoreStorePort } from "@open-managed-agents/app/modules/memory-stores";
export { sessionEventStorePort } from "@open-managed-agents/app/modules/session-events";
export { sessionResourceStorePort } from "@open-managed-agents/app/modules/session-resources";
export { sessionThreadEventStorePort } from "@open-managed-agents/app/modules/session-thread-events";
export { sessionThreadStorePort } from "@open-managed-agents/app/modules/session-threads";
export {
  sessionCreateAdmissionPort,
  sessionStorePort,
} from "@open-managed-agents/app/modules/sessions";
export { skillStorePort } from "@open-managed-agents/app/modules/skills";
export { tunnelStorePort } from "@open-managed-agents/app/modules/tunnels";
export { userProfileStorePort } from "@open-managed-agents/app/modules/user-profiles";
export { vaultStorePort } from "@open-managed-agents/app/modules/vaults";

export {
  createBetterAuthComponent,
  createFilesBlobs,
  createMemoryBlobs,
  createNodeRealtime,
  createNodeSecrets,
  InProcessEventStreamHub,
  migrateNodeDatabase,
  nodeDefaults,
  openNodeDatabase,
  PgEventStreamHub,
  SqlPollingEventStreamHub,
} from "@open-managed-agents/main-node/components";
export {
  loadNodeConfig,
  NodeConfigError,
  redactNodeConfig,
} from "@open-managed-agents/main-node/config";
export { createNodeControlPlane } from "@open-managed-agents/main-node/control-plane";
export { serveNodeControlPlane } from "@open-managed-agents/main-node/serve";
export {
  createNodeWhiteBoxAdmission,
  getHarnessCatalog,
  NODE_ROLES,
  parseNodeRole,
  registerHarness,
  resolveNodeRoleCapabilities,
  setDefaultHarness,
} from "@open-managed-agents/control-plane-node";

export {
  calculateVirtualUnitUsageCost,
  calculateWhiteBoxUsageSpend,
  composeSessionCreateAdmissions,
  EMPTY_VIRTUAL_UNIT_PRICING_CATALOG,
  emptyWorkspaceUsageSnapshot,
  evaluateWorkspaceQuota,
  formatPicoAsUsd,
  MemoryWorkspaceUsageSource,
  normalizeWorkspaceQuotaLimits,
  parseUnsignedBigInt,
  parseUsdToPico,
  parseVirtualUnitPricingCatalog,
  parseWorkspaceQuotaPolicy,
  PICO_PER_USD,
  resolveEffectiveWorkspaceQuotaLimits,
  resolveQuotaWindowBounds,
  serializeWorkspaceQuotaPolicyForDiagnostics,
  virtualUnitCostPico,
  WELL_KNOWN_VIRTUAL_UNITS,
  WorkspaceQuotaAdmission,
} from "@open-managed-agents/managed-agents-application";
export { SqlWorkspaceUsageSource } from "@open-managed-agents/managed-agents-adapters-sql";
