// Sandbox-visible resource conventions are owned by the existing core contract.
export { SESSION_SKILLS_ROOT, SESSION_OUTPUTS_PATH, sessionSkillVersionRoot, sessionOutputsReminder } from "@open-managed-agents/runtime-resource-contract";
export { DEFAULT_WORKSPACE_ROOT, PLATFORM_ROOT, ensureWritableDirsCommand, workspaceRootFromProbe, workspaceRootOf } from "./ports";
export type {
  ProcessHandle,
  SandboxManagedProcessSpec,
  SandboxManagedProcessHandle,
  SandboxManagedProcessPort,
  SandboxDuplexProcess,
  SandboxDuplexProcessPort,
  SandboxDuplexProcessSpec,
  SandboxCheckpointHandle,
  SandboxCheckpointKind,
  SandboxCheckpointScope,
  SandboxPort,
  FullHarnessSandboxPort,
  SandboxFactoryCapabilities,
  SandboxExecutor,
  SandboxFactory,
  SandboxFactoryContext,
  SandboxFactoryEnv,
  SandboxProviderPort,
  SandboxRuntimeCapabilities,
  SandboxRuntimeHandle,
  SandboxRuntimePort,
  SandboxRuntimeStatus,
  SandboxWorkspaceBackupPort,
  SandboxManagedWorkspaceLifecyclePort,
  SandboxSessionOutputMountPort,
} from "./ports";
export {
  supportsDuplexProcess,
  supportsManagedWorkspaceLifecycle,
  withSandboxFactoryCapabilities,
  supportsSandboxRuntime,
  supportsSessionOutputMount,
  supportsWorkspaceBackup,
  readS3MemoryBucket,
} from "./ports";
export {
  runWithSandboxLease,
  SandboxLeaseLostError,
  type RunWithSandboxLeaseOptions,
  type SandboxLeaseScheduler,
} from "./lease";

export {
  probeSandboxLiveness,
  startSandboxHeartbeat,
  withSandboxRecovery,
  SandboxRecoveryFailedError,
  SandboxReplacedError,
  type SandboxHeartbeatOptions,
  type SandboxLiveness,
  type SandboxRecovery,
  type SandboxRecoveryOptions,
} from "./recovery";

export {
  withSandboxExecutionGuard,
  SandboxExecutionFencedError,
  type SandboxExecutionGuard,
} from "./execution-guard";

export {
  withSandboxReadinessBarrier,
  SandboxReadinessTimeoutError,
  type SandboxReadinessBarrier,
  type SandboxReadinessBarrierOptions,
} from "./readiness-barrier";

export {
  initialLazySandboxFsmState,
  isLazySandboxActive,
  isLazySandboxDestroyedOrDestroying,
  hashLazySandboxDiscreteState,
  stepLazySandboxLifecycle,
  checkLazySandboxLifecycleInvariants,
  checkLazySandboxLifecycleTransitionInvariants,
  type LazySandboxPhase,
  type LazySandboxFsmState,
  type LazySandboxFsmInput,
  type LazySandboxFsmInputType,
  type LazySandboxFsmEffect,
  type LazySandboxFsmEffectFor,
  type LazySandboxFsmRejectionReason,
  type LazySandboxFsmStepResult,
  type LazySandboxInvariantViolation,
} from "./lazy-lifecycle-fsm";

export {
  LazySandboxDestroyedError,
  LazySandboxLifecycle,
  type LazySandboxLifecycleOptions,
} from "./lazy-lifecycle";

export {
  DefaultSandboxOrchestrator,
  type SandboxOrchestrator,
  type SandboxCapabilities,
  type ProvisionInput,
  type OrchestratorMemoryMount,
  type OrchestratorBackupHandle,
  type WorkspaceBackupService,
  type DefaultSandboxOrchestratorDeps,
} from "./orchestrator";

export { createNoEnvironmentSandbox, isNoEnvironmentSandbox } from "./no-environment";

// Sandbox SDK v2 domain contract: the three Ports the core calls.
export { RetryableSandboxError, SandboxGoneError, SANDBOX_LEASE_MARGIN_MS, assertLeaseCoversIdle } from "./sandbox-ports";
export type {
  Acquired,
  EgressPolicy,
  EnvironmentSnapshotRef,
  HostPattern,
  MemoryStoreBinding,
  ResumeRef,
  SandboxEgressPort,
  SandboxHandle,
  SandboxLifecyclePort,
  SandboxPlan,
  SandboxPorts,
  SandboxStoragePort,
  Substitution,
} from "./sandbox-ports";
export {
  createSandboxImageCatalog,
  EMPTY_SANDBOX_IMAGE_CATALOG,
  parseSandboxImageCatalog,
  rejectSandboxImageSelection,
  resolveSandboxImage,
  SandboxImageCatalogError,
  SandboxImageUnavailableError,
} from "./sandbox-images";
export type {
  ResolvedSandboxImage,
  SandboxImageCatalog,
  SandboxImageCatalogEntry,
  SandboxImageCatalogListing,
} from "./sandbox-images";
export {
  buildAptScript,
  buildFullSetupScript,
  ENVIRONMENT_PACKAGES_ROOT,
  ENVIRONMENT_PACKAGE_PATHS,
  environmentCommandPath,
  ensureEnvironmentPackages,
  hasEnvironmentPackages,
  parseExecResult,
  UNKNOWN_EXIT_CODE,
} from "./environment-packages";
export type {
  EnvironmentPackages,
  EnvironmentPackagesOptions,
  EnvironmentPackagesPath,
  EnvironmentPackagesProgress,
  PackageSandbox,
} from "./environment-packages";

export { reconcileSandboxResourceEnvironment } from "./resource-environment";
export {
  SESSION_MCP_RECEIPTS_CALLS_PATH,
  SESSION_MCP_RECEIPTS_CAPABILITIES_PATH,
  SESSION_MCP_RECEIPTS_INDEX_PATH,
  SESSION_MCP_RECEIPTS_ROOT,
  sessionMcpReceiptsResourceFact,
} from "@open-managed-agents/runtime-resource-contract";
export type {
  SessionMcpReceiptsMode,
  SessionMcpReceiptsResourceFact,
  SessionResourceFacts,
} from "@open-managed-agents/runtime-resource-contract";
