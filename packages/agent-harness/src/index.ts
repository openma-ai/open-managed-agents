// Public API of the agent harness: the harness contract, the registry and
// built-in loops, the per-turn helpers both Session hosts (Cloudflare SessionDO
// and the Node control plane) compose, and the event-log → model history
// projection. Platform implementations stay in the hosts and arrive as Ports
// on HarnessContext.

export type {
  FileResolver,
  HarnessContext,
  HarnessDisposeReason,
  HarnessInterface,
  HarnessPendingInterruptContext,
  HarnessRuntime,
  HistoryStore,
  ProcessHandle,
  ResolvedFile,
  SandboxExecutor,
} from "./interface";
export {
  HarnessLease,
  HarnessLeaseDisposedError,
  HarnessLeaseSupersededError,
  getHarnessCatalog,
  registerHarness,
  resolveHarness,
  setDefaultHarness,
  type HarnessCatalog,
  type HarnessDescriptor,
  type HarnessExecutionPlacement,
  type HarnessFactory,
  type HarnessLeaseFsmState,
  type HarnessLeaseOptions,
} from "./registry";
export { registerCoreHarnesses } from "./builtins";
export {
  ACP_PROXY_HARNESS_DESCRIPTOR,
  ACP_SANDBOX_HARNESS_DESCRIPTOR,
  CORE_HARNESS_DESCRIPTORS,
  PI_HARNESS_DESCRIPTOR,
} from "@open-managed-agents/api-types";
export { PiHarness } from "./pi-loop";
export {
  AcpRecoveryFenceError,
  buildAcpSemanticRecoveryPrompt,
  createPiRecoverySummarizer,
  rebuildAcpContext,
  recoverAcpContext,
  renderAcpRecoveryPrompt,
  selectAcpRecoveryWindow,
  type AcpCanonicalPosition,
  type AcpCompactionBoundaryPayload,
  type AcpCompactionCoverage,
  type AcpCompactionPersistenceResult,
  type AcpRecoveryCompactionStatus,
  type AcpRecoveryContentBlock,
  type AcpRecoveryEvent,
  type AcpRecoverySummarizer,
  type AcpRecoverySummarizerInput,
  type AcpRecoveryWindow,
  type AcpRecoveryWindowOptions,
  type AcpSemanticRecoveryOptions,
  type AcpSemanticRecoveryReason,
  type RecoverAcpContextOptions,
  type RecoverAcpContextResult,
  type StructuredAcpRecoveryPrompt,
} from "./acp-recovery";
export { answerAcpPermission, type AcpPermissionRequest, type AcpPermissionResponse } from "./acp-permission";
export { AcpSandboxHarness } from "./acp-sandbox-loop";
export { resolveRepositoryLocalPath } from "./acp-proxy-delivery";

export { readHarnessAgentModelSettings } from "./agent-model-settings";
export {
  createPiModelRuntime,
  findPiCatalogModel,
  toAiSdkLanguageModel,
  PI_UNKNOWN_MODEL_CONTEXT_WINDOW,
  PI_UNKNOWN_MODEL_MAX_TOKENS,
  resolvePiCatalogContextWindow,
  resolvePiCatalogModelId,
  type PiModelCardBinding,
  type PiModelConfig,
  type PiModelRuntime,
} from "./pi-provider";
export {
  PI_CONTEXT_OUTPUT_RESERVE_TOKENS,
  PiSummaryCompactionPolicy,
  estimatePiMessagesTokens,
  piCompactionInputBudget,
  resolvePiCompactionPolicy,
  type PiCompactionCheckContext,
  type PiCompactionPolicy,
  type PiCompactionResult,
  type PiCompactionRunContext,
  type PiSummaryCompactionOptions,
} from "./pi-compaction";
export {
  resolveCompactionSummaryInstructions,
  resolveCompactionTriggerInputTokens,
} from "./compaction-config";
export {
  bindStoredModelCardCredentials,
  delegationCredentials,
  type ResolvedModelCardCredentials,
} from "./model-card-credentials";

export { composeSystemPrompt, platformGuidance } from "./platform-guidance";
export { resolveAppendablePrompts, listAppendablePrompts, type AppendablePrompt } from "./appendable-prompts";
export {
  getSkillFiles,
  getSkillFilesFromManagedSource,
  mountSkillFiles,
  registerSkill,
  resolveCustomSkillMounts,
  resolveCustomSkills,
  resolveSkills,
  type SkillCatalogKvPort,
  type SkillFileBucketPort,
  type SkillMountDescriptor,
} from "./skills";
export {
  agentUsesAssemblySkillMount,
  isSkillAutoInlinable,
  isSkillModelAccessible,
  matchSkillPattern,
  resolveSkillAssemblyConfig,
  resolveSkillPermission,
  resolveSkillVisibility,
  skillMountsShouldFetchBodies,
  type SkillAssemblyConfig,
  type SkillMountMode,
  type SkillPermission,
  type SkillVisibility,
} from "./assembly/skill-config";
export {
  DEFAULT_WINDOW_RESET_MAX_NOTES,
  DEFAULT_WINDOW_RESET_NOTE_MAX_CHARS,
  DEFAULT_WINDOW_RESET_WARNING_FRACTION,
  resolveReassemblyConfig,
  type ContextWindowPolicy,
  type PostCompactionToolRetention,
  type ReassemblyConfig,
} from "./assembly/reassembly-config";
export {
  SummaryContextWindowPolicy,
  WindowResetContextWindowPolicy,
  listRegisteredContextWindowPolicies,
  measureContextWindowUsage,
  registerContextWindowPolicy,
  resolveContextWindowPolicy,
  unregisterContextWindowPolicy,
  type ContextWindowPolicyFactory,
  type ContextWindowPolicyStrategy,
  type ContextWindowPolicyToolContext,
  type ContextWindowTransitionContext,
  type ContextWindowTransitionResult,
  type ContextWindowUsageHintContext,
  type ContextWindowUsageSnapshot,
} from "./assembly/strategies/context-window";
export {
  HISTORY_TOOL_NAME,
  buildSessionHistoryIndex,
  createHistoryTool,
  type CreateHistoryToolOptions,
  type HistoryEntryRole,
  type HistoryWindowSummary,
  type IndexedHistoryEntry,
  type SessionHistoryIndex,
} from "./assembly/components/history-tool";
export {
  NOTES_TOOL_NAME,
  createNotesTool,
  type CreateNotesToolOptions,
} from "./assembly/components/notes-tool";
export {
  WINDOW_NOTES_WARNING_SOURCE,
  broadcastWindowNoteDelete,
  broadcastWindowNoteWrite,
  formatWindowNotesIndex,
  normalizeWindowNotePath,
  restoreWindowNotes,
  type WindowNoteRecord,
} from "./assembly/window-notes-state";
export { resolveRuntimeSkillFiles, resolveSubagentSkillReminders } from "./runtime-skills";
export { assertRuntimeAgentSnapshot, resolvePinnedSubagent, resolveThreadAgentSnapshot } from "./agent-snapshot";

export { ToolFailureError, buildTools, disposeTools, mainModelToolOptions } from "./tools";
export {
  DEFAULT_TOOL_EXECUTION_CAPABILITY,
  DISPATCHER_WORKSPACE_ROOT_UNKNOWN,
  bashToolExecutionCapability,
  createDispatcherForbiddenSandbox,
  dirPathResourceKey,
  filePathResourceKey,
  getDeclaredToolCapability,
  isReadOnlyBashCommand,
  mcpToolExecutionCapability,
  resolveToolCapability,
  withToolExecutionCapability,
  type ResolvedToolExecutionCapability,
  type ToolExecutionCapability,
  type ToolWithExecutionCapability,
} from "./tool-capabilities";
export {
  CODEMODE_TOOL_NAME,
  codemodeToolExecutionMode,
  createCodemodeTool,
  type CodemodeHostTool,
  type CodemodeRuntime,
  type CodemodeCheckpoint,
  type CodemodeCheckpointStore,
} from "./codemode";
export { buildPermissionReviewTranscript, PERMISSION_REVIEW_CONTEXT_LIMITS, type PermissionReviewContextOptions } from "./permission-review-context";
export { parkUnknownToolRetry, requestUnknownToolRetry } from "./unknown-tool-retry";
export { resolveProxiedToolCall } from "./tool-proxy";
export {
  classifyToolExecutionPlane,
  HOST_IO_TOOL_NAMES,
  isHostIoToolName,
  isSandboxLocalToolName,
  MCP_TOOL_NAME_PREFIX,
  SANDBOX_LOCAL_TOOL_NAMES,
  type ToolExecutionPlane,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";
export {
  buildCustomToolResultProjection,
  buildDeniedToolConfirmationResultEvent,
  buildDispatchedUnknownWarningEvent,
  buildInterruptedToolResultEvent,
  buildToolResultEvent,
  classifyToolExecutionError,
  DEFAULT_TOOL_DENY_MESSAGE,
  DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT,
  DISPATCHED_UNKNOWN_WARNING_MESSAGE,
  emitDeniedToolConfirmation,
  emitInterruptedToolResult,
  emitToolResult,
  emitWorkerToolResult,
  executeConfirmedToolViaBroadcast,
  formatDeniedToolMessage,
  formatModelFacingToolError,
  hasDispatchedUnknownWarning,
  isDispatchedUnknownError,
  isExecutionFenceLostError,
  isMcpToolName,
  isToolFailureError,
  normalizeToolResultContentBlocks,
  resolveToolResultFamily,
  toolResultFamilyForToolName,
  toolResultFamilyForUseType,
  toToolRequestErrorResult,
  toToolResultDomainContentBlocks,
  toToolResultWireContentBlocks,
  type ClassifiedToolExecutionError,
  type ConfirmedExecutableTool,
  type ExecuteConfirmedToolViaBroadcastInput,
  type HarnessBroadcastPort,
  type ToolResultBroadcastEvent,
  type ToolResultFamily,
  type WireAgentMcpToolResultEvent,
  type WireAgentToolResultEvent,
  type WireDispatchedUnknownWarningEvent,
  type WireToolResultContentBlock,
  type WireToolResultEvent,
} from "@open-managed-agents/session-runtime-contract/tool-result";

export { eventsToMessages, eventsToMessagesAsync } from "./history/events-to-messages";
export { INTERRUPTED_TOOL_RESULT_TEXT, interruptRequiresActionClosure } from "./history/interrupted-tool-calls";
export { stampEvent, stampEventImmediate, type HistoryStampClock } from "./history/event-stamp";
export { InMemoryHistory } from "./history/in-memory-history";

export {
  InMemoryHarnessEventLog,
  createHarnessSession,
  createHarnessSlotRunner,
  createLocalToolDispatcher,
  holdToolCall,
  isHeldToolResult,
  type HarnessEventLogPort,
  type HarnessHostTool,
  type HarnessHostToolContext,
  type HarnessHostToolMode,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessSlotRunnerOptions,
  type HarnessStreamFrame,
  type HarnessToolApprovalDecision,
  type HarnessToolApprovalPolicy,
  type HarnessTurnResult,
  type HeldToolResult,
  type SequencedSessionEvent,
} from "./harness-session";
