// The components a Node control plane is assembled from. A distribution
// builds each one (or reuses a default) and hands the set to
// createNodeControlPlane(). The OMA default distribution builds them from
// environment variables in @open-managed-agents/main-node/components
// (nodeDefaults); another distribution may wire different adapters.
//
// Nothing here opens a connection or picks a driver.

import type { EmailSender } from "@open-managed-agents/email";
import type {
  DeadLetterQueue,
  Queue,
  SessionExecutionWakeupMessage,
} from "@open-managed-agents/queue";
import type {
  SessionCreateAdmissionPort,
  WorkspaceUsageSourcePort,
} from "@open-managed-agents/managed-agents-application";
import type { NodeDatabase } from "@open-managed-agents/node-database";
import type { NodePlatformStores } from "@open-managed-agents/platform-node";

import type { NodeAuth } from "./auth.js";
import type { NodeBlobs } from "./blobs.js";
import type { NodeConfig } from "./config.js";
import type { EventStreamHub } from "./lib/event-stream-hub.js";
import type { NodeSessionSandboxAdapter } from "./lib/node-session-sandbox.js";
import type { NodeSecrets } from "./secrets.js";

export interface NodeRealtime {
  /** Fanout for legacy /v1/oma event streams. */
  hub: EventStreamHub;
  /**
   * How official /v1 Session streams see events produced on other replicas:
   * null means this is the only replica and the in-memory runtime stream is
   * complete; otherwise each replica also tails the canonical SQL projection
   * at this interval.
   */
  replicaSync: { pollIntervalMs: number } | null;
  /** Shown in /health as backends.hub. */
  description: string;
  stop?(): Promise<void> | void;
}

export interface NodeSessionWakeupQueueComponent {
  queue: Queue<SessionExecutionWakeupMessage>;
  dlq?: DeadLetterQueue<SessionExecutionWakeupMessage> | null;
  /** `"native"` = broker/push queue (zero execution-table polling); `"sql"` = SQL-table queue fallback. */
  kind?: "native" | "sql";
  /** Shown in /health as backends.session_wakeup_queue. */
  description: string;
  stop?(): Promise<void> | void;
}

export type NodeSessionWakeupQueueOverride =
  | NodeSessionWakeupQueueComponent
  | Queue<SessionExecutionWakeupMessage>;

export interface NodeComponents {
  config: NodeConfig;
  database: NodeDatabase;
  /** null: nothing that needs sealing (vault credentials, integrations, …) is available. */
  secrets: NodeSecrets | null;
  /** null: every request is the "default" tenant (AUTH_DISABLED). */
  auth: NodeAuth | null;
  email: EmailSender | null;
  /** The provider's Sandbox SDK v2 adapter for Session sandboxes. Required in
   * standalone mode; optional in serverless mode (where an Environment Worker
   * runs Session sandboxes). */
  sessionSandboxAdapter?: NodeSessionSandboxAdapter;
  realtime: NodeRealtime;
  /** Optional custom session-execution wakeup queue adapter (#589).
   *  Overrides `SESSION_WAKEUP_QUEUE` default adapter selection (and is required
   *  when `SESSION_WAKEUP_QUEUE=external`). */
  sessionWakeupQueue?: NodeSessionWakeupQueueOverride;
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
