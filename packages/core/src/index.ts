/**
 * @openma/core — Pure domain models, inbound/outbound Ports, storage Ports,
 * white-box usage/quota/admission contracts, and minimal pure default hooks
 * and error types. Zero runtime external dependencies; zero business
 * implementations.
 *
 * Locked public surface: ADR 0020.
 */

// ─── Domain models ────────────────────────────────────────────────────────
export type * from "@open-managed-agents/managed-agents-ports/domain/agent";
export type * from "@open-managed-agents/managed-agents-ports/domain/agent-definition";
export type * from "@open-managed-agents/managed-agents-ports/domain/credential";
export type * from "@open-managed-agents/managed-agents-ports/domain/deployment";
export type * from "@open-managed-agents/managed-agents-ports/domain/deployment-run";
export type * from "@open-managed-agents/managed-agents-ports/domain/dream";
export type * from "@open-managed-agents/managed-agents-ports/domain/environment";
export type * from "@open-managed-agents/managed-agents-ports/domain/environment-work";
export type * from "@open-managed-agents/managed-agents-ports/domain/file";
export type * from "@open-managed-agents/managed-agents-ports/domain/json";
export type * from "@open-managed-agents/managed-agents-ports/domain/mcp";
export type * from "@open-managed-agents/managed-agents-ports/domain/memory-store";
export type * from "@open-managed-agents/managed-agents-ports/domain/memory";
export type * from "@open-managed-agents/managed-agents-ports/domain/model";
export type * from "@open-managed-agents/managed-agents-ports/domain/session";
export type * from "@open-managed-agents/managed-agents-ports/domain/session-bootstrap";
export type * from "@open-managed-agents/managed-agents-ports/domain/session-event";
export type * from "@open-managed-agents/managed-agents-ports/domain/session-resource";
export type * from "@open-managed-agents/managed-agents-ports/domain/session-thread";
export type * from "@open-managed-agents/managed-agents-ports/domain/skill";
export type * from "@open-managed-agents/managed-agents-ports/domain/tunnel";
export type * from "@open-managed-agents/managed-agents-ports/domain/user-profile";
export type * from "@open-managed-agents/managed-agents-ports/domain/vault";

// ─── White-box usage pricing, budget & workspace quota contracts ──────────
export type * from "@open-managed-agents/managed-agents-ports/sessions/workspace-quota";
export type * from "@open-managed-agents/managed-agents-ports/sessions/budget";
export type {
  BudgetAmount,
  ListCostPicoStore,
  ListPricing,
  ModelEgress,
  SessionBudgetGate,
  TokenUsage,
} from "@open-managed-agents/domain/sessions";
export { SessionBudgetReachedError } from "@open-managed-agents/domain/sessions";

// ─── Session admission hooks (pure contracts + no-op admit-all defaults) ──
export { admitAllSessionCreates } from "@open-managed-agents/managed-agents-ports/sessions/admission";
export type {
  SessionCreateAdmissionDecision,
  SessionCreateAdmissionInput,
  SessionCreateAdmissionLogger,
  SessionCreateAdmissionPort,
  SessionCreateAdmissionRejection,
  SessionVaultAdmissionInput,
} from "@open-managed-agents/managed-agents-ports/sessions/admission";
export {
  admitAllSessionWork,
  type SessionWorkAdmissionDecision,
  type SessionWorkAdmissionInput,
  type SessionWorkAdmissionPort,
  type SessionWorkKind,
} from "@open-managed-agents/managed-agents-ports/sessions/work-admission";

// ─── Inbound application Ports ────────────────────────────────────────────
export type * from "@open-managed-agents/managed-agents-ports/ports";
export type { MemoryVersionActor } from "@open-managed-agents/managed-agents-ports/ports";

// ─── Outbound domain, execution & persistence Ports ───────────────────────
export type * from "@open-managed-agents/managed-agents-ports/files/content-store";
export type * from "@open-managed-agents/managed-agents-ports/files/persistence";
export type * from "@open-managed-agents/managed-agents-ports/environments/persistence";
export type * from "@open-managed-agents/managed-agents-ports/environment-work/availability-waiter";
export type * from "@open-managed-agents/managed-agents-ports/environment-work/credential-issuer";
export type * from "@open-managed-agents/managed-agents-ports/environment-work/enqueuer";
export type * from "@open-managed-agents/managed-agents-ports/environment-work/environment-source";
export type * from "@open-managed-agents/managed-agents-ports/environment-work/persistence";
export type * from "@open-managed-agents/managed-agents-ports/environment-work/wakeup";
export type * from "@open-managed-agents/managed-agents-ports/deployments/agent-source";
export type * from "@open-managed-agents/managed-agents-ports/deployments/environment-source";
export type * from "@open-managed-agents/managed-agents-ports/deployments/file-source";
export type * from "@open-managed-agents/managed-agents-ports/deployments/memory-store-source";
export type * from "@open-managed-agents/managed-agents-ports/deployments/persistence";
export type * from "@open-managed-agents/managed-agents-ports/deployments/schedule-planner";
export type * from "@open-managed-agents/managed-agents-ports/deployments/session-launcher";
export type * from "@open-managed-agents/managed-agents-ports/deployments/vault-source";
export type * from "@open-managed-agents/managed-agents-ports/deployment-runs/persistence";
export type * from "@open-managed-agents/managed-agents-ports/dreams/curator";
export type * from "@open-managed-agents/managed-agents-ports/dreams/execution-scheduler";
export type * from "@open-managed-agents/managed-agents-ports/dreams/memory-workspace";
export type * from "@open-managed-agents/managed-agents-ports/dreams/memory-store-source";
export type * from "@open-managed-agents/managed-agents-ports/dreams/persistence";
export type * from "@open-managed-agents/managed-agents-ports/dreams/port";
export type * from "@open-managed-agents/managed-agents-ports/dreams/session-source";
export type * from "@open-managed-agents/managed-agents-ports/memory-stores/persistence";
export type * from "@open-managed-agents/managed-agents-ports/memories/content-descriptor";
export type * from "@open-managed-agents/managed-agents-ports/memories/memory-store-source";
export type * from "@open-managed-agents/managed-agents-ports/memories/persistence";
export type * from "@open-managed-agents/managed-agents-ports/models/catalog-source";
export type * from "@open-managed-agents/managed-agents-ports/sessions/agent-source";
export type * from "@open-managed-agents/managed-agents-ports/sessions/environment-source";
export type * from "@open-managed-agents/managed-agents-ports/sessions/memory-store-source";
export type * from "@open-managed-agents/managed-agents-ports/sessions/resource-resolver";
export type * from "@open-managed-agents/managed-agents-ports/session-events/session-source";
export type * from "@open-managed-agents/managed-agents-ports/session-events/stream";
export type * from "@open-managed-agents/managed-agents-ports/session-events/processing";
export type * from "@open-managed-agents/managed-agents-ports/session-events/work-outcome-interrupt";
export type * from "@open-managed-agents/managed-agents-ports/session-execution/events";
export type * from "@open-managed-agents/managed-agents-ports/session-execution/lifecycle";
export type * from "@open-managed-agents/managed-agents-ports/session-execution/port";
export type * from "@open-managed-agents/managed-agents-ports/session-execution/context-source";
export type * from "@open-managed-agents/managed-agents-ports/session-execution/history-source";
export {
  projectionEventIdCollision,
  projectionEventIdCollisionWarning,
  type FindRuntimeProjectionSession,
  type ProjectSessionRuntimeState,
  type ProjectSessionRuntimeStateResult,
  type ProjectionEventIdCollision,
  type SessionRuntimeProjectionPersistencePort,
  type WorkFinalizationProjectionGuard,
} from "@open-managed-agents/managed-agents-ports/session-execution/projection-persistence";
export type * from "@open-managed-agents/managed-agents-ports/session-execution/work-inputs";
export type * from "@open-managed-agents/managed-agents-ports/session-execution/work-startup-failure";
export type * from "@open-managed-agents/managed-agents-ports/session-execution/threads";
export type * from "@open-managed-agents/managed-agents-ports/session-resources/file-source";
export type * from "@open-managed-agents/managed-agents-ports/session-resources/persistence";
export type * from "@open-managed-agents/managed-agents-ports/session-thread-events/persistence";
export type * from "@open-managed-agents/managed-agents-ports/session-thread-events/stream";
export type * from "@open-managed-agents/managed-agents-ports/session-thread-events/thread-source";
export type * from "@open-managed-agents/managed-agents-ports/session-threads/persistence";
export type * from "@open-managed-agents/managed-agents-ports/tunnels/certificate-authority";
export type * from "@open-managed-agents/managed-agents-ports/tunnels/persistence";
export type * from "@open-managed-agents/managed-agents-ports/tunnels/provisioner";
export type * from "@open-managed-agents/managed-agents-ports/tunnels/token-manager";
export type * from "@open-managed-agents/managed-agents-ports/skills/package-compiler";
export type * from "@open-managed-agents/managed-agents-ports/skills/persistence";
export type * from "@open-managed-agents/managed-agents-ports/vaults/persistence";
export type * from "@open-managed-agents/managed-agents-ports/user-profiles/enrollment-issuer";
export type * from "@open-managed-agents/managed-agents-ports/user-profiles/persistence";
export type * from "@open-managed-agents/managed-agents-ports/credentials/cap-cli-device-flow";
export type * from "@open-managed-agents/managed-agents-ports/credentials/mcp-oauth";
export type * from "@open-managed-agents/managed-agents-ports/credentials/mcp-oauth-cli";
export type * from "@open-managed-agents/managed-agents-ports/credentials/cli-catalog";
export type * from "@open-managed-agents/managed-agents-ports/credentials/persistence";
export type * from "@open-managed-agents/managed-agents-ports/credentials/validation";
export type * from "@open-managed-agents/managed-agents-ports/credentials/vault-source";
export type * from "@open-managed-agents/managed-agents-ports/work-finalization/ports";
export type {
  CanonicalWorkSuccessor,
  CanonicalWorkTurnInspection,
  CanonicalWorkTurnRow,
} from "@open-managed-agents/managed-agents-ports/work-finalization/turn-plan";
export type * from "@open-managed-agents/managed-agents-ports/work-bootstrap/ports";
export {
  CustomInvocationConflict,
  type CustomInvocation,
  type CustomInvocationPersistence,
  type CustomInvocationScope,
} from "@open-managed-agents/managed-agents-ports/custom-tool-invocations";
export type { CoreCustomToolDefinition } from "@open-managed-agents/managed-agents-ports/custom-tool-mcp";

// ─── Canonical Storage Ports ──────────────────────────────────────────────
export type * from "./stores";
