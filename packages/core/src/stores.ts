import type { AgentStore } from "@open-managed-agents/agent-store";
import type { CredentialStore } from "@open-managed-agents/credential-store";
import type { DeploymentRunStore } from "@open-managed-agents/deployment-run-store";
import type { DeploymentStore } from "@open-managed-agents/deployment-store";
import type { DreamStore } from "@open-managed-agents/dream-store";
import type { EnvironmentStore } from "@open-managed-agents/environment-store";
import type { EnvironmentWorkStore } from "@open-managed-agents/environment-work-store";
import type { FileStore } from "@open-managed-agents/file-store";
import type { MemoryDocumentStore } from "@open-managed-agents/memory-document-store";
import type { MemoryStoreStore } from "@open-managed-agents/memory-store-store";
import type { SessionEventStore } from "@open-managed-agents/session-event-store";
import type { SessionResourceStore } from "@open-managed-agents/session-resource-store";
import type { SessionStore } from "@open-managed-agents/session-store";
import type { SessionThreadStore } from "@open-managed-agents/session-thread-store";
import type { SkillStore } from "@open-managed-agents/skill-store";
import type { TunnelStore } from "@open-managed-agents/tunnel-store";
import type { UserProfileStore } from "@open-managed-agents/user-profile-store";
import type { VaultStore } from "@open-managed-agents/vault-store";

export type * from "@open-managed-agents/agent-store";
export type * from "@open-managed-agents/credential-store";
export type * from "@open-managed-agents/deployment-run-store";
export type * from "@open-managed-agents/deployment-store";
export type * from "@open-managed-agents/dream-store";
export type * from "@open-managed-agents/environment-store";
export type * from "@open-managed-agents/environment-work-store";
export type * from "@open-managed-agents/file-content-store";
export type * from "@open-managed-agents/file-store";
export type * from "@open-managed-agents/memory-document-store";
export type * from "@open-managed-agents/memory-store-store";
export type * from "@open-managed-agents/session-event-store";
export type * from "@open-managed-agents/session-resource-store";
export type * from "@open-managed-agents/session-store";
export type {
  ArchiveSessionThread,
  ArchiveSessionThreadResult as ArchiveSessionThreadRecordResult,
  InsertSessionThread,
  ListSessionThreads,
  SessionThreadListPosition,
  SessionThreadLocation,
  SessionThreadStore,
} from "@open-managed-agents/session-thread-store";
export type * from "@open-managed-agents/skill-store";
export type * from "@open-managed-agents/tunnel-store";
export type * from "@open-managed-agents/user-profile-store";
export type * from "@open-managed-agents/vault-store";

/**
 * Full set of canonical managed-platform storage Ports.
 * Pass a partial override to `nodeDefaults(config, { stores })` in `@openma/server`
 * to swap any individual storage backend while keeping SQL defaults for the rest.
 */
export interface ManagedPlatformStores {
  agents: AgentStore;
  credentials: CredentialStore;
  deployments: DeploymentStore;
  deploymentRuns: DeploymentRunStore;
  dreams: DreamStore;
  environments: EnvironmentStore;
  environmentWork: EnvironmentWorkStore;
  files: FileStore;
  memoryStores: MemoryStoreStore;
  memories: MemoryDocumentStore;
  skills: SkillStore;
  tunnels: TunnelStore;
  userProfiles: UserProfileStore;
  sessions: SessionStore;
  sessionResources: SessionResourceStore;
  sessionEvents: SessionEventStore;
  sessionThreads: SessionThreadStore;
  vaults: VaultStore;
}
