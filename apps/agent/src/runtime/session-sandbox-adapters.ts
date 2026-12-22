// SANDBOX_ADAPTER picks which SandboxAdapterPort is composed into the shared
// Session runtime (session-sandbox.ts). Nothing else in SessionDO depends on
// the adapter.

import type { Env } from "@open-managed-agents/shared";
import type { RuntimeResourceScope } from "@open-managed-agents/runtime-resource-contract";
import type { CloudflareSandboxImage } from "./sandbox";
import { createCloudflareSessionSandbox, type SandboxExecutionFence } from "./cloudflare-session-sandbox";
import { createE2BSessionSandbox } from "./e2b-session-sandbox";
import type { SessionNetworking } from "@open-managed-agents/sandbox-port-kit";
import { relaySandboxCredential, relaySandboxToken } from "./session-sandbox-token";
import type { PortsSessionSandbox, SessionSandboxIdleTimer } from "@open-managed-agents/session-runtime";
import type { EnvironmentPackages } from "@open-managed-agents/sandbox";
import type { SessionSandboxStateStorage } from "./session-sandbox-do-state";

export interface SessionSandboxDeps {
  env: Env;
  /** Where the Session sandbox record lives (session-sandbox-do-state). */
  storage: SessionSandboxStateStorage;
  /** Sandbox Durable Object name for the Cloudflare adapter. */
  sandboxId: string;
  /** Operator catalog image for the Cloudflare adapter; null = SANDBOX. */
  sandboxImage: CloudflareSandboxImage | null;
  session(): { tenantId: string; environmentId: string; sessionId: string; agentId: string | null };
  /** The Session agent's harness name (sandbox token scope, #561; both adapters' egress). */
  harness(): string | null;
  networking(): Promise<SessionNetworking | undefined>;
  /** Normalized hostnames of MCP servers configured on the Session's agent. */
  mcpHosts?(): readonly string[];
  /** Attached repository hosts (platform channels under `limited` networking). */
  repositoryChannels?(): Promise<readonly string[]> | readonly string[];
  /** The Session's current execution attempt (design §0.0 rule 10). */
  fence(): SandboxExecutionFence | undefined;
  /** Stable sandbox fence held by the durable tool worker while parked tools execute. */
  toolWorkerFence?(): SandboxExecutionFence | undefined;
  /** Checks whether a fence captured by an overlapping tool worker still belongs to the active continuous drain. */
  isToolWorkerFenceCurrent?(fence: SandboxExecutionFence): boolean;
  warn(message: string): void;
  /** The core's idle pause timer (design §0.0b A.1). */
  idleTimer: Omit<SessionSandboxIdleTimer, "pauseMs">;
  /** Environment cache (Cloudflare adapter): the Session's Environment config now. */
  environmentConfig?(): Promise<{ id?: string; config?: { packages?: EnvironmentPackages } } | null>;
  /** Pinned ACP agent selection for `acp-sandbox` sessions (environment cache key). */
  acpAgent?(): { registry?: string; pi_version?: string } | undefined;
  /** The Durable Object's waitUntil, for background environment snapshot builds. */
  waitUntil?(promise: Promise<unknown>): void;
}

export function createSessionSandbox(adapter: string | undefined, deps: SessionSandboxDeps): PortsSessionSandbox<unknown> {
  const name = adapter ?? "cloudflare";
  if (name === "cloudflare") {
    return createCloudflareSessionSandbox({ ...deps, relayToken: (attempt, sandbox) => relaySandboxToken(deps.env, attempt, deps.harness(), sandbox) }) as PortsSessionSandbox<unknown>;
  }
  if (name === "e2b") {
    return createE2BSessionSandbox({ env: deps.env, storage: deps.storage, scope: () => scopeOf(deps.session()), networking: deps.networking, ...(deps.mcpHosts === undefined ? {} : { mcpHosts: deps.mcpHosts }), ...(deps.repositoryChannels === undefined ? {} : { repositoryChannels: deps.repositoryChannels }), fence: deps.fence, toolWorkerFence: deps.toolWorkerFence, isToolWorkerFenceCurrent: deps.isToolWorkerFenceCurrent, relayToken: (attempt, sandbox) => relaySandboxToken(deps.env, attempt, deps.harness(), sandbox), relayCredential: (attempt, sandbox) => relaySandboxCredential(deps.env, attempt, deps.harness(), sandbox), warn: deps.warn, idleTimer: deps.idleTimer }) as PortsSessionSandbox<unknown>;
  }
  throw new Error(`Unknown SANDBOX_ADAPTER: ${name}`);
}

function scopeOf(s: { tenantId: string; environmentId: string; sessionId: string }): RuntimeResourceScope {
  return { workspaceId: s.tenantId, environmentId: s.environmentId, sessionId: s.sessionId, workId: s.sessionId };
}
