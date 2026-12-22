import { validateBudgetUpdate } from "./budget";
import { sessionBootstrapExecutionEvents } from "@open-managed-agents/session-runtime-contract/coordination";
import type { Agent } from "@open-managed-agents/managed-agents-ports/domain/agent";
import type { Environment } from "@open-managed-agents/managed-agents-ports/domain/environment";
import type { Session, SessionAgent } from "@open-managed-agents/managed-agents-ports/domain/session";
import type { SessionBootstrapEvent } from "@open-managed-agents/managed-agents-ports/domain/session-bootstrap";
import type { SessionThreadAgent } from "@open-managed-agents/managed-agents-ports/domain/session-thread";
import {
  resolveAgentSkills,
  resolveAgentTools,
} from "../agents/definition-resolution";
import { validateAgentMcpServerHeaders } from "@open-managed-agents/domain/mcp";
import {
  validateAgentWebToolDomainConfigs,
  validateSessionAgentNetworking,
} from "@open-managed-agents/domain/networking";
import {
  validateAcpStoredToolPermissions,
  validateAcpToolPermissionInput,
} from "../agents/acp-tool-permissions";
import type { AgentModelInput } from "../ports/agents";
import type {
  ArchiveSessionCommand,
  ArchiveSessionResult,
  CreateSessionCommand,
  CreateSessionResult,
  DeleteSessionCommand,
  DeleteSessionResult,
  ListSessionsQuery,
  ListSessionsResult,
  RetrieveSessionQuery,
  RetrieveSessionResult,
  SessionsApplicationPort,
  SessionResourceInput,
  SpendLimit,
  UpdateSessionCommand,
  UpdateSessionResult,
} from "../ports/sessions";
import type { SessionAgentSelector } from "../ports/sessions";
import type { SessionAgentSourcePort } from "@open-managed-agents/managed-agents-ports/sessions/agent-source";
import type { SessionEnvironmentSourcePort } from "@open-managed-agents/managed-agents-ports/sessions/environment-source";
import type { SessionStore } from "@open-managed-agents/session-store";
import type { SessionResourceResolverPort } from "@open-managed-agents/managed-agents-ports/sessions/resource-resolver";
import type { SessionLifecycleCommandPort } from "@open-managed-agents/managed-agents-ports/session-execution/lifecycle";
import type { SessionCreateAdmissionPort } from "./admission";
import type {
  DeploymentSessionLauncherPort,
  LaunchDeploymentSession,
  LaunchDeploymentSessionResult,
} from "@open-managed-agents/managed-agents-ports/deployments/session-launcher";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

function encodeCursorPart(value: string): string {
  return btoa(encodeURIComponent(value))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function decodeCursorPart(value: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  const standard = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, "=");
  try {
    const decoded = decodeURIComponent(atob(padded));
    return encodeCursorPart(decoded) === value ? decoded : null;
  } catch {
    return null;
  }
}

interface SessionCursor {
  order: "asc" | "desc";
  direction: "next" | "previous";
  createdAt: string;
  sessionId: string;
}

function encodeSessionCursor(
  session: Session,
  order: SessionCursor["order"],
  direction: SessionCursor["direction"],
): string {
  return `sessions.${order}.${direction}.${encodeCursorPart(session.createdAt)}.${encodeCursorPart(session.id)}`;
}

function decodeSessionCursor(value: string): SessionCursor | null {
  const [scope, order, direction, createdAt, sessionId, extra] = value.split(".");
  if (
    scope !== "sessions" ||
    (order !== "asc" && order !== "desc") ||
    (direction !== "next" && direction !== "previous") ||
    createdAt === undefined ||
    sessionId === undefined ||
    extra !== undefined
  ) return null;
  const decodedCreatedAt = decodeCursorPart(createdAt);
  const decodedSessionId = decodeCursorPart(sessionId);
  if (
    decodedCreatedAt === null ||
    decodedSessionId === null ||
    decodedSessionId.length === 0 ||
    Number.isNaN(Date.parse(decodedCreatedAt)) ||
    new Date(decodedCreatedAt).toISOString() !== decodedCreatedAt
  ) return null;
  return { order, direction, createdAt: decodedCreatedAt, sessionId: decodedSessionId };
}

export interface SessionsApplicationServiceDependencies {
  workspaceId: string;
  store: SessionStore;
  agents: SessionAgentSourcePort;
  environments: SessionEnvironmentSourcePort;
  resources: SessionResourceResolverPort;
  lifecycle: SessionLifecycleCommandPort;
  /**
   * Rate limit / daily cap / usage gate, evaluated before any Session row,
   * event, or runtime work is persisted. Required so no host can silently
   * drop the gates.
   */
  admission: SessionCreateAdmissionPort;
  clock: { now(): Date };
  ids: { nextSessionId(): string };
  /** Emits `session.updated` for budget changes and resumes a session paused
   * at budget_reached. Optional: without it budget changes are stored only. */
  budgetEvents?: Pick<Required<import("../ports/session-events").SessionEventsApplicationPort>, "recordBudgetUpdate">;
}

function snapshotThreadAgent(agent: Agent): SessionThreadAgent {
  return {
    type: "agent",
    id: agent.id,
    description: agent.description,
    mcpServers: agent.mcpServers,
    metadata: agent.metadata,
    model: agent.model,
    name: agent.name,
    ...(agent.openma !== undefined && { openma: agent.openma }),
    skills: agent.skills,
    system: agent.system,
    tools: agent.tools,
    version: agent.version,
  };
}

async function findPinnedAgent(
  source: SessionAgentSourcePort,
  workspaceId: string,
  agentId: string,
  version: number,
): Promise<Agent | null> {
  const current = await source.findCurrent({ workspaceId, agentId });
  if (current !== null && current.archivedAt !== null) return null;
  if (current?.version === version) return current;
  return source.findVersion({ workspaceId, agentId, version });
}

export async function snapshotSessionAgent(
  agent: Agent,
  source: SessionAgentSourcePort,
  workspaceId: string,
): Promise<SessionAgent | null> {
  const roster: SessionThreadAgent[] = [];
  const configuredMultiagent = agent.multiagent;
  if (configuredMultiagent !== null && (
    configuredMultiagent.type !== "multiagent_20261001" ||
    configuredMultiagent.advisor?.type !== "disabled" ||
    configuredMultiagent.workflows?.type !== "disabled" ||
    configuredMultiagent.subagents == null
  )) return null;
  const subagents = configuredMultiagent?.subagents;
  const entries = subagents?.type === "enabled" ? subagents.predefinedAgents : [];
  for (const entry of entries) {
    const member = await findPinnedAgent(source, workspaceId, entry.agentId, entry.version);
    if (member === null) return null;
    roster.push(snapshotThreadAgent(member));
  }
  return {
    id: agent.id,
    description: agent.description,
    mcpServers: agent.mcpServers,
    metadata: agent.metadata,
    model: agent.model,
    multiagent:
      agent.multiagent === null
        ? null
        : {
            type: "multiagent_20261001",
            advisor: { type: "disabled" },
            subagents:
              subagents?.type === "disabled"
                ? { type: "disabled" }
                : {
                    type: "enabled",
                    inlineAgents: subagents?.type === "enabled"
                      ? subagents.inlineAgents
                      : { type: "disabled" },
                    predefinedAgents: roster,
                  },
            workflows: { type: "disabled" },
          },
    name: agent.name,
    ...(agent.openma !== undefined && { openma: agent.openma }),
    skills: agent.skills,
    system: agent.system,
    tools: agent.tools,
    version: agent.version,
  };
}

function normalizeModel(model: string | AgentModelInput): SessionAgent["model"] {
  if (typeof model === "string") return { id: model };
  return {
    id: model.id,
    ...(model.effort != null && { effort: model.effort }),
    ...(model.inferenceGeo != null && { inferenceGeo: model.inferenceGeo }),
    ...(model.speed != null && { speed: model.speed }),
  };
}

async function applyOverrides(
  agent: Agent,
  selector: SessionAgentSelector,
  source: SessionAgentSourcePort,
  workspaceId: string,
): Promise<SessionAgent | null> {
  const snapshot = await snapshotSessionAgent(agent, source, workspaceId);
  if (snapshot === null) return null;
  if (selector.type !== "overrides") return snapshot;
  return {
    ...snapshot,
    ...(selector.mcpServers !== undefined && {
      mcpServers: selector.mcpServers,
    }),
    ...(selector.model !== undefined && {
      model: normalizeModel(selector.model),
    }),
    ...(selector.skills !== undefined && {
      skills: resolveAgentSkills(selector.skills),
    }),
    ...(selector.system !== undefined && { system: selector.system }),
    ...(selector.tools !== undefined && {
      tools: resolveAgentTools(selector.tools),
    }),
  };
}

function patchMetadata(
  current: Record<string, string>,
  patch: Record<string, string | null> | null,
): Record<string, string> {
  if (patch === null) return {};
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

interface InternalCreateSessionCommand {
  agent: SessionAgentSelector;
  environmentId: string;
  initialEvents: SessionBootstrapEvent[];
  deploymentId: string | null;
  budget?: SpendLimit;
  metadata?: Record<string, string>;
  resources?: SessionResourceInput[];
  title?: string | null;
  vaultIds?: string[];
}

export class SessionsApplicationService
  implements SessionsApplicationPort, DeploymentSessionLauncherPort
{
  constructor(private readonly dependencies: SessionsApplicationServiceDependencies) {}

  async createSession(command: CreateSessionCommand): Promise<CreateSessionResult> {
    return this.createSessionRecord({
      ...command,
      initialEvents: command.initialEvents ?? [],
      deploymentId: null,
    });
  }

  private async createSessionRecord(
    command: InternalCreateSessionCommand,
  ): Promise<CreateSessionResult> {
    const selectedVersion =
      command.agent.type === "versioned" || command.agent.type === "overrides"
        ? command.agent.version
        : undefined;
    const agent =
      selectedVersion !== undefined
        ? await findPinnedAgent(
            this.dependencies.agents,
            this.dependencies.workspaceId,
            command.agent.agentId,
            selectedVersion,
          )
        : await this.dependencies.agents.findCurrent({
            workspaceId: this.dependencies.workspaceId,
            agentId: command.agent.agentId,
          });
    if (agent === null || agent.archivedAt !== null) {
      return {
        type: "dependency_not_found",
        message: `Agent ${command.agent.agentId} was not found`,
      };
    }
    const sessionAgent = await applyOverrides(
      agent,
      command.agent,
      this.dependencies.agents,
      this.dependencies.workspaceId,
    );
    if (sessionAgent === null) {
      return {
        type: "dependency_not_found",
        message: `A multiagent roster member for Agent ${agent.id} was not found`,
      };
    }
    const invalidMcpHeaders = validateAgentMcpServerHeaders(sessionAgent.mcpServers);
    if (invalidMcpHeaders !== null) {
      return { type: "invalid_request", message: invalidMcpHeaders.message };
    }
    // Same rule as agent create/update: a stored ACP agent with per-tool
    // permissions is rejected here rather than run with them ignored.
    const invalidAcpPermissions =
      command.agent.type === "overrides" && command.agent.tools !== undefined
        ? validateAcpToolPermissionInput(agent.openma?.harness, command.agent.tools)
        : validateAcpStoredToolPermissions(agent.openma?.harness, agent.tools);
    if (invalidAcpPermissions !== null) {
      return { type: "invalid_request", message: invalidAcpPermissions };
    }
    if (command.agent.type === "overrides" && command.agent.tools !== undefined) {
      const invalidWebToolDomains = validateAgentWebToolDomainConfigs(
        command.agent.tools,
      );
      if (invalidWebToolDomains !== null) {
        return { type: "invalid_request", message: invalidWebToolDomains };
      }
    }

    const environment = await this.dependencies.environments.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
    });
    if (environment === null || environment.archivedAt !== null) {
      return {
        type: "dependency_not_found",
        message: `Environment ${command.environmentId} was not found`,
      };
    }

    const invalidSessionNetworking = validateSessionAgentNetworking(
      sessionAgent,
      environment,
    );
    if (invalidSessionNetworking !== null) {
      return { type: "invalid_request", message: invalidSessionNetworking };
    }

    const plainEnv = environmentPlainEnv(environment);
    const admission = await this.dependencies.admission.admit({
      workspaceId: this.dependencies.workspaceId,
      agentId: agent.id,
      environmentId: environment.id,
      isLocalRuntime:
        environment.config.type === "self_hosted" || agent.openma?.runtimeBinding != null,
      vaultIds: command.vaultIds ?? [],
      ...(plainEnv !== undefined && { environmentPlainEnv: plainEnv }),
    });
    if (admission.type !== "admitted") return admission;

    const timestamp = this.dependencies.clock.now().toISOString();
    const sessionId = this.dependencies.ids.nextSessionId();
    const resolvedResources =
      command.resources === undefined || command.resources.length === 0
        ? { type: "resolved" as const, resources: [], secrets: [] }
        : await this.dependencies.resources.resolve({
            workspaceId: this.dependencies.workspaceId,
            sessionId,
            createdAt: timestamp,
            resources: command.resources,
          });
    if (resolvedResources.type !== "resolved") return resolvedResources;
    const session: Session = {
      id: sessionId,
      agent: sessionAgent,
      archivedAt: null,
      budget: command.budget ?? null,
      createdAt: timestamp,
      environmentId: command.environmentId,
      metadata: command.metadata ?? {},
      // Bootstrap definitions use the same stable identity as canonical input
      // encoding. End spans update this aggregate; they must not invent it.
      outcomeEvaluations: sessionBootstrapExecutionEvents({
        sessionId, createdAt: timestamp, initialEvents: command.initialEvents,
      }).flatMap(event => event.type === "user.define_outcome" ? [{
        type: "outcome_evaluation" as const, completedAt: null,
        description: event.description, explanation: null, iteration: 0,
        outcomeId: event.outcomeId, result: "pending" as const,
      }] : []),
      resources: resolvedResources.resources,
      stats: {},
      status: "running",
      title: command.title ?? null,
      updatedAt: timestamp,
      usage: {},
      vaultIds: command.vaultIds ?? [],
      ...(command.deploymentId !== null && {
        deploymentId: command.deploymentId,
      }),
    };
    const inserted = await this.dependencies.store.insert({
      workspaceId: this.dependencies.workspaceId,
      session,
      initialEvents: command.initialEvents,
      resourceSecrets: resolvedResources.secrets,
    });
    await this.dependencies.lifecycle.sessionStarted({
      workspaceId: this.dependencies.workspaceId,
      sessionId: inserted.session.id,
      session: inserted.session,
      environment,
      initialEvents: command.initialEvents,
    });
    return { type: "created", session: inserted.session };
  }

  async launch(
    input: LaunchDeploymentSession,
  ): Promise<LaunchDeploymentSessionResult> {
    if (input.workspaceId !== this.dependencies.workspaceId) {
      return {
        type: "rejected",
        errorType: "session_creation_rejected_error",
        message: "Deployment Session workspace does not match its application scope",
      };
    }
    const resources: SessionResourceInput[] = [];
    for (const [resourceIndex, resource] of input.deployment.resources.entries()) {
      if (resource.kind === "file") {
        resources.push({
          type: "file",
          fileId: resource.fileId,
          ...(resource.mountPath !== undefined && {
            mountPath: resource.mountPath,
          }),
        });
        continue;
      }
      if (resource.kind === "memory_store") {
        resources.push({
          type: "memory_store",
          memoryStoreId: resource.memoryStoreId,
          ...(resource.access !== undefined && { access: resource.access }),
          ...(resource.instructions !== undefined && {
            instructions: resource.instructions,
          }),
        });
        continue;
      }
      const secret = input.resourceSecrets.find(
        (candidate) => candidate.resourceIndex === resourceIndex,
      );
      if (secret === undefined) {
        return {
          type: "rejected",
          errorType: "session_resource_not_found_error",
          message: `Deployment resource ${resourceIndex} has no authorization token`,
        };
      }
      resources.push({
        type: "github_repository",
        authorizationToken: secret.authorizationToken,
        url: resource.url,
        ...(resource.checkout !== undefined && { checkout: resource.checkout }),
        ...(resource.mountPath !== undefined && {
          mountPath: resource.mountPath,
        }),
      });
    }
    const created = await this.createSessionRecord({
      agent: {
        type: "versioned",
        agentId: input.deployment.agent.id,
        version: input.deployment.agent.version,
      },
      environmentId: input.deployment.environmentId,
      initialEvents: input.deployment.initialEvents,
      deploymentId: input.deployment.id,
      ...(input.deployment.budget != null && {
        budget: input.deployment.budget,
      }),
      metadata: input.deployment.metadata,
      resources,
      title: input.deployment.name,
      vaultIds: input.deployment.vaultIds,
    });
    if (created.type === "created") {
      return { type: "launched", sessionId: created.session.id };
    }
    return {
      type: "rejected",
      errorType:
        created.type === "dependency_not_found"
          ? "session_resource_not_found_error"
          : "session_creation_rejected_error",
      message: created.message,
    };
  }

  async retrieveSession(query: RetrieveSessionQuery): Promise<RetrieveSessionResult> {
    const record = await this.dependencies.store.findCurrent({
      workspaceId: this.dependencies.workspaceId,
      sessionId: query.sessionId,
    });
    return record === null
      ? { type: "not_found" }
      : { type: "found", session: record.session };
  }

  async updateSession(command: UpdateSessionCommand): Promise<UpdateSessionResult> {
    const current = await this.dependencies.store.findCurrent({
      workspaceId: this.dependencies.workspaceId,
      sessionId: command.sessionId,
    });
    if (current === null) return { type: "not_found" };

    const budgetError = validateBudgetUpdate(current.session, command.budget);
    if (budgetError !== null) {
      return { type: "invalid_request", message: budgetError };
    }

    const updatesAgent = command.agent?.tools !== undefined
      || command.agent?.mcpServers !== undefined;
    if (updatesAgent && current.session.status !== "idle") {
      return {
        type: "invalid_request",
        message: "Session must be idle to update the agent configuration",
      };
    }
    const invalidAcpPermissions = command.agent?.tools === undefined
      ? null
      : validateAcpToolPermissionInput(
          current.session.agent.openma?.harness,
          command.agent.tools,
        );
    if (invalidAcpPermissions !== null) {
      return { type: "invalid_request", message: invalidAcpPermissions };
    }
    if (command.agent?.mcpServers !== undefined) {
      const invalidMcpHeaders = validateAgentMcpServerHeaders(
        command.agent.mcpServers,
      );
      if (invalidMcpHeaders !== null) {
        return { type: "invalid_request", message: invalidMcpHeaders.message };
      }
    }
    if (command.agent?.tools !== undefined) {
      const invalidWebToolDomains = validateAgentWebToolDomainConfigs(
        command.agent.tools,
      );
      if (invalidWebToolDomains !== null) {
        return { type: "invalid_request", message: invalidWebToolDomains };
      }
    }

    const next: Session = {
      ...current.session,
      ...(command.agent !== undefined && {
        agent: {
          ...current.session.agent,
          ...(command.agent.mcpServers !== undefined && {
            mcpServers: command.agent.mcpServers,
          }),
          ...(command.agent.tools !== undefined && {
            tools: resolveAgentTools(command.agent.tools),
          }),
        },
      }),
      ...(command.budget !== undefined && { budget: command.budget }),
      ...(command.metadata !== undefined && {
        metadata: patchMetadata(current.session.metadata, command.metadata),
      }),
      ...(command.title !== undefined && { title: command.title }),
      ...(command.vaultIds !== undefined && { vaultIds: command.vaultIds }),
      updatedAt: this.dependencies.clock.now().toISOString(),
    };
    const updatesVaults = command.vaultIds !== undefined;
    if (updatesAgent || updatesVaults) {
      const environment = await this.dependencies.environments.find({
        workspaceId: this.dependencies.workspaceId,
        environmentId: current.session.environmentId,
      });
      if (environment !== null) {
        if (updatesAgent) {
          const invalidSessionNetworking = validateSessionAgentNetworking(
            next.agent,
            environment,
          );
          if (invalidSessionNetworking !== null) {
            return { type: "invalid_request", message: invalidSessionNetworking };
          }
        }
        if (updatesVaults && this.dependencies.admission.admitVaultUpdate !== undefined) {
          const plainEnv = environmentPlainEnv(environment);
          const vaultDecision = await this.dependencies.admission.admitVaultUpdate({
            workspaceId: this.dependencies.workspaceId,
            environmentId: environment.id,
            isLocalRuntime:
              environment.config.type === "self_hosted" || next.agent.openma?.runtimeBinding != null,
            vaultIds: next.vaultIds,
            ...(plainEnv !== undefined && { environmentPlainEnv: plainEnv }),
          });
          if (vaultDecision.type !== "admitted") {
            return { type: "invalid_request", message: vaultDecision.message };
          }
        }
      }
    }
    const replaced = await this.dependencies.store.replaceCurrent({
      workspaceId: this.dependencies.workspaceId,
      sessionId: command.sessionId,
      expectedRevision: current.revision,
      next,
    });
    if (replaced.type === "not_found") return { type: "not_found" };
    if (replaced.type === "revision_conflict") {
      return {
        type: "version_conflict",
        message: `Session changed concurrently at revision ${replaced.actualRevision}`,
      };
    }
    if (
      command.budget !== undefined &&
      this.dependencies.budgetEvents !== undefined &&
      !sameBudget(current.session.budget ?? null, command.budget)
    ) {
      await this.dependencies.budgetEvents.recordBudgetUpdate({
        sessionId: command.sessionId,
        previous: current.session,
      });
    }
    return { type: "updated", session: replaced.record.session };
  }

  async archiveSession(
    command: ArchiveSessionCommand,
  ): Promise<ArchiveSessionResult> {
    const result = await this.dependencies.store.archiveCurrent({
      workspaceId: this.dependencies.workspaceId,
      sessionId: command.sessionId,
      archivedAt: this.dependencies.clock.now().toISOString(),
    });
    if (result.type === "archived") {
      await this.dependencies.lifecycle.sessionStopped({
        workspaceId: this.dependencies.workspaceId,
        sessionId: command.sessionId,
        session: result.record.session,
        reason: "archived",
      });
    }
    return result.type === "not_found"
      ? { type: "not_found" }
      : { type: "archived", session: result.record.session };
  }

  async deleteSession(
    command: DeleteSessionCommand,
  ): Promise<DeleteSessionResult> {
    const current = await this.dependencies.store.findCurrent({
      workspaceId: this.dependencies.workspaceId,
      sessionId: command.sessionId,
    });
    if (current === null) return { type: "not_found" };
    const result = await this.dependencies.store.deleteCurrent({
      workspaceId: this.dependencies.workspaceId,
      sessionId: command.sessionId,
    });
    if (result.type === "deleted") {
      await this.dependencies.lifecycle.sessionStopped({
        workspaceId: this.dependencies.workspaceId,
        sessionId: command.sessionId,
        session: current.session,
        reason: "deleted",
      });
    }
    return result.type === "not_found"
      ? { type: "not_found" }
      : { type: "deleted", sessionId: command.sessionId };
  }

  async listSessions(query: ListSessionsQuery): Promise<ListSessionsResult> {
    const order = query.order ?? "desc";
    const cursor =
      query.cursor === undefined ? undefined : decodeSessionCursor(query.cursor);
    if (cursor === null || (cursor !== undefined && cursor.order !== order)) {
      return { type: "invalid_request", message: "Invalid sessions page cursor" };
    }
    const pageSize = Math.min(
      Math.max(query.pageSize ?? DEFAULT_PAGE_SIZE, 1),
      MAX_PAGE_SIZE,
    );
    const records = await this.dependencies.store.listCurrent({
      workspaceId: this.dependencies.workspaceId,
      limit: pageSize + 1,
      includeArchived: query.includeArchived ?? false,
      order,
      ...(query.agentId !== undefined && { agentId: query.agentId }),
      ...(query.agentVersion !== undefined && {
        agentVersion: query.agentVersion,
      }),
      ...(query.createdAfter !== undefined && {
        createdAfter: query.createdAfter,
      }),
      ...(query.createdAtOrAfter !== undefined && {
        createdAtOrAfter: query.createdAtOrAfter,
      }),
      ...(query.createdBefore !== undefined && {
        createdBefore: query.createdBefore,
      }),
      ...(query.createdAtOrBefore !== undefined && {
        createdAtOrBefore: query.createdAtOrBefore,
      }),
      ...(query.deploymentId !== undefined && {
        deploymentId: query.deploymentId,
      }),
      ...(query.memoryStoreId !== undefined && {
        memoryStoreId: query.memoryStoreId,
      }),
      ...(query.statuses !== undefined && { statuses: query.statuses }),
      ...(cursor !== undefined && {
        position: {
          createdAt: cursor.createdAt,
          sessionId: cursor.sessionId,
          direction: cursor.direction,
        },
      }),
    });
    const hasMore = records.length > pageSize;
    const selected = hasMore ? records.slice(0, pageSize) : records;
    const sessions = selected.map((record) => record.session);
    if (cursor?.direction === "previous") sessions.reverse();
    const first = sessions[0];
    const last = sessions[sessions.length - 1];
    const hasPrevious =
      cursor === undefined
        ? false
        : cursor.direction === "previous"
          ? hasMore
          : sessions.length > 0;
    const hasNext =
      cursor?.direction === "previous" ? sessions.length > 0 : hasMore;
    return {
      type: "page",
      page: {
        sessions,
        previousCursor:
          hasPrevious && first !== undefined
            ? encodeSessionCursor(first, order, "previous")
            : null,
        nextCursor:
          hasNext && last !== undefined
            ? encodeSessionCursor(last, order, "next")
            : null,
      },
    };
  }
}

function environmentPlainEnv(
  environment: Environment,
): Record<string, string> | undefined {
  const merged = {
    ...environment.openma?.runtime?.env,
    ...environment.openma?.env,
  };
  return Object.keys(merged).length === 0 ? undefined : merged;
}

function sameBudget(
  a: { amountMinor: string; currency: string } | null,
  b: { amountMinor: string; currency: string } | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.amountMinor === b.amountMinor && a.currency === b.currency;
}
