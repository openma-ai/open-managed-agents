// @open-managed-agents/control-plane-node: the OpenMA control plane for Node,
// independent of any database driver, blob backend, sandbox provider, or
// identity provider. A distribution builds NodeComponents (database, auth,
// blobs, sandbox, realtime, secrets, email) and passes them to
// createNodeControlPlane(); serveNodeControlPlane() listens.
//
// The OMA default distribution, which picks adapters from environment
// variables, is @open-managed-agents/main-node.

export {
  createNodeControlPlane,
  type NodeControlPlane,
  type NodeControlPlaneApp,
} from "./control-plane.js";
export { serveNodeControlPlane, type NodeServer, type ServeNodeControlPlaneOptions } from "./serve.js";

export type {
  NodeComponentOverrides,
  NodeComponents,
  NodeRealtime,
  NodeSessionWakeupQueueComponent,
  NodeSessionWakeupQueueOverride,
} from "./components.js";
export { sandboxIdlePauseMs, type NodeSessionSandboxAdapter } from "./lib/node-session-sandbox.js";
export type { SandboxAdapterPort, SandboxVendorPort } from "@open-managed-agents/sandbox-port-kit";
export type { NodeAuth, NodeAuthSession, NodeSignInMethods } from "./auth.js";
export type {
  FilesBlobs,
  MemoryBlobPollerContext,
  MemoryBlobs,
  NodeBlobs,
  S3Location,
} from "./blobs.js";
export {
  NODE_ROLES,
  parseNodeRole,
  parseVirtualUnitPricingCatalog,
  parseWorkspaceQuotaPolicy,
  redactNodeConfig,
  resolveNodeRoleCapabilities,
  type BlobBackendConfig,
  type DatabaseConfig,
  type NodeConfig,
  type NodeEnvironment,
  type NodeProcessMode,
  type NodeRole,
  type NodeRoleCapabilities,
  type NodeUsageConfig,
  type RealtimeFanoutConfig,
  type RealtimeFanoutMode,
  type SessionWakeupQueueConfig,
  type SessionWakeupQueueMode,
  type VirtualUnitPricingCatalog,
  type WorkspaceQuotaPolicy,
} from "./config.js";
export {
  createNodeSessionWakeupMetrics,
  defaultSessionWakeupQueueConfig,
  NodeSessionWakeupOutboxPublisher,
  normalizeNodeSessionWakeupQueue,
  type NodeSessionWakeupOutboxPublisherDependencies,
  type NodeSessionWakeupPublishReport,
} from "./lib/node-session-wakeup-queue.js";
export {
  createNodeWhiteBoxAdmission,
  type NodeWhiteBoxAdmissionDeps,
} from "./lib/node-whitebox-quota.js";
export {
  buildNodeRoleLayer,
  createNodeRoleSupervisor,
  NodeBrainPlaneTag,
  NodeSchedulerPlaneTag,
  NodeToolPlaneTag,
  type NodeRolePlaneHandles,
  type NodeRoleSupervisor,
  type PlaneLifecycleHandle,
} from "./lib/node-role-layers.js";
export type {
  NodeAuthDatabase,
  NodeAuthDatabaseOptions,
  NodeDatabase,
  NodeDialect,
} from "@open-managed-agents/node-database";
export { createNodeSecrets, type NodeSecrets, type PurposeCipher } from "./secrets.js";
export { ensureTenantSqlite } from "./tenants.js";

export {
  createManagedSessionRealtimeHub,
  InProcessEventStreamHub,
  type EventStreamHub,
  type EventStreamHubAttachOptions,
  type EventWriter,
} from "./lib/event-stream-hub.js";
export { SqlPollingEventStreamHub, type SqlPollingEventStreamHubOptions } from "./lib/sql-polling-event-stream-hub.js";
export {
  IncrementalWireProjection,
  NodeProjectionSlotRunner,
  type IncrementalOpenBatchCalls,
  type NodeProjectionSlotRunnerOptions,
} from "./lib/node-projection-helper.js";
export {
  LocalPullToolWorker,
  type LocalPullToolWorkerOptions,
} from "./local-worker.js";
export { parseAllowHosts } from "./lib/skill-sources.js";

// Deployment composition: register code-owned harnesses before creating sessions.
// The registry is process-scoped, shared by discovery and both session resolvers.
export { registerHarness, setDefaultHarness, getHarnessCatalog, type HarnessFactory, type HarnessDescriptor, type HarnessCatalog, type HarnessExecutionPlacement } from "@open-managed-agents/agent-harness";
export type { HarnessInterface, HarnessContext } from "@open-managed-agents/agent-harness";
