import type {
  Environment,
  EnvironmentConfig,
  EnvironmentOpenMaExtensions,
  EnvironmentPackages,
} from "@open-managed-agents/managed-agents-ports/domain/environment";
import type {
  ArchiveEnvironmentCommand,
  ArchiveEnvironmentResult,
  CreateEnvironmentCommand,
  CreateEnvironmentResult,
  DeleteEnvironmentCommand,
  DeleteEnvironmentResult,
  EnvironmentConfigInput,
  EnvironmentOpenMaInput,
  EnvironmentPackagesInput,
  EnvironmentsApplicationPort,
  ListEnvironmentsQuery,
  ListEnvironmentsResult,
  RetrieveEnvironmentQuery,
  RetrieveEnvironmentResult,
  UpdateEnvironmentCommand,
  UpdateEnvironmentResult,
} from "../ports/environments";
import { validatePlainEnvironmentVars } from "@open-managed-agents/domain/env-vars";
import { validateEnvironmentNetworking } from "@open-managed-agents/domain/networking";
import type { EnvironmentStore } from "@open-managed-agents/environment-store";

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

function encodeEnvironmentCursor(environment: Environment): string {
  return `environments.${encodeCursorPart(environment.createdAt)}.${encodeCursorPart(environment.id)}`;
}

function decodeEnvironmentCursor(
  value: string,
): { createdAt: string; environmentId: string } | null {
  const [scope, createdAt, environmentId, extra] = value.split(".");
  if (
    scope !== "environments" ||
    createdAt === undefined ||
    environmentId === undefined ||
    extra !== undefined
  ) return null;
  const decodedCreatedAt = decodeCursorPart(createdAt);
  const decodedEnvironmentId = decodeCursorPart(environmentId);
  if (
    decodedCreatedAt === null ||
    decodedEnvironmentId === null ||
    decodedEnvironmentId.length === 0 ||
    Number.isNaN(Date.parse(decodedCreatedAt)) ||
    new Date(decodedCreatedAt).toISOString() !== decodedCreatedAt
  ) return null;
  return { createdAt: decodedCreatedAt, environmentId: decodedEnvironmentId };
}

function normalizePackages(
  input: EnvironmentPackagesInput | null | undefined,
): EnvironmentPackages {
  return {
    apt: input?.apt ?? [],
    cargo: input?.cargo ?? [],
    gem: input?.gem ?? [],
    go: input?.go ?? [],
    npm: input?.npm ?? [],
    pip: input?.pip ?? [],
  };
}

function normalizeConfig(
  input: EnvironmentConfigInput | null | undefined,
): EnvironmentConfig {
  if (input?.type === "self_hosted") return { type: "self_hosted" };
  const networking = input?.type === "cloud" ? input.networking : undefined;
  return {
    type: "cloud",
    networking:
      networking?.type === "limited"
        ? {
            type: "limited",
            allowMcpServers: networking.allowMcpServers ?? false,
            allowPackageManagers: networking.allowPackageManagers ?? false,
            allowedHosts: networking.allowedHosts ?? [],
          }
        : { type: "unrestricted" },
    packages: normalizePackages(
      input?.type === "cloud" ? input.packages : undefined,
    ),
  };
}

/** Merge an OpenMA extension patch; `null` clears, absent keeps. Returns
 * `undefined` when nothing remains so stored documents stay CMA-shaped. */
function patchOpenMa(
  current: EnvironmentOpenMaExtensions | undefined,
  patch: EnvironmentOpenMaInput | undefined,
): EnvironmentOpenMaExtensions | undefined {
  const next: EnvironmentOpenMaExtensions = { ...current };
  if (patch?.sandboxImage === null) delete next.sandboxImage;
  else if (patch?.sandboxImage !== undefined) next.sandboxImage = patch.sandboxImage;
  if (patch?.env === null) delete next.env;
  else if (patch?.env !== undefined) {
    if (Object.keys(patch.env).length === 0) delete next.env;
    else next.env = { ...patch.env };
  }
  if (patch?.runtime === null) delete next.runtime;
  else if (patch?.runtime !== undefined) {
    next.runtime = { runtimeId: patch.runtime.runtimeId, placement: patch.runtime.placement ?? "host", env: { ...patch.runtime.env } };
  }
  return Object.keys(next).length === 0 ? undefined : next;
}

function openMaConflict(
  config: EnvironmentConfig,
  openma: EnvironmentOpenMaExtensions | undefined,
  input?: EnvironmentOpenMaInput,
): string | null {
  if (input?.runtime && "directories" in input.runtime) {
    return input.runtime.placement === "sandbox"
      ? "_oma.runtime.directories is forbidden for sandbox placement"
      : "_oma.runtime.directories is not yet supported for host placement";
  }
  if (config.type === "self_hosted" && openma?.sandboxImage !== undefined) {
    return "_oma.sandbox_image is only supported for cloud environments";
  }
  // An Environment either provisions a sandbox (cloud) or attaches to an
  // existing Runtime (self_hosted) — never both.
  if (config.type === "cloud" && openma?.runtime !== undefined) {
    return "_oma.runtime is only supported for self_hosted environments";
  }
  if (openma?.env !== undefined) {
    const badEnv = validatePlainEnvironmentVars(openma.env, "_oma.env");
    if (badEnv !== null) return badEnv;
  }
  if (openma?.runtime !== undefined) {
    if (!["host", "sandbox"].includes(openma.runtime.placement ?? "host")) {
      return "_oma.runtime.placement must be sandbox or host";
    }
    if (openma.runtime.runtimeId.trim().length === 0) {
      return "_oma.runtime.runtime_id must not be empty";
    }
    const badRuntimeEnv = validatePlainEnvironmentVars(openma.runtime.env, "_oma.runtime.env");
    if (badRuntimeEnv !== null) return badRuntimeEnv;
  }
  return null;
}

function patchMetadata(
  current: Record<string, string>,
  patch: Record<string, string | null>,
): Record<string, string> {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

export interface EnvironmentsApplicationServiceDependencies {
  workspaceId: string;
  store: EnvironmentStore;
  clock: { now(): Date };
  ids: { nextEnvironmentId(): string };
}

export class EnvironmentsApplicationService
  implements EnvironmentsApplicationPort
{
  constructor(
    private readonly dependencies: EnvironmentsApplicationServiceDependencies,
  ) {}

  async createEnvironment(
    command: CreateEnvironmentCommand,
  ): Promise<CreateEnvironmentResult> {
    if (command.name.trim().length === 0) {
      return { type: "invalid_request", message: "Environment name must not be empty" };
    }
    const config = normalizeConfig(command.config);
    const invalidNetworking = validateEnvironmentNetworking(config);
    if (invalidNetworking !== null) {
      return { type: "invalid_request", message: invalidNetworking };
    }
    const openma = patchOpenMa(undefined, command.openma);
    const conflict = openMaConflict(config, openma, command.openma);
    if (conflict !== null) return { type: "invalid_request", message: conflict };
    const timestamp = this.dependencies.clock.now().toISOString();
    const environment: Environment = {
      id: this.dependencies.ids.nextEnvironmentId(),
      archivedAt: null,
      config,
      createdAt: timestamp,
      description: command.description ?? null,
      metadata: command.metadata ?? {},
      name: command.name,
      updatedAt: timestamp,
      ...(command.scope != null && { scope: command.scope }),
      ...(openma !== undefined && { openma }),
    };
    const record = await this.dependencies.store.insert({
      workspaceId: this.dependencies.workspaceId,
      environment,
    });
    return { type: "created", environment: record.environment };
  }

  async retrieveEnvironment(
    query: RetrieveEnvironmentQuery,
  ): Promise<RetrieveEnvironmentResult> {
    const record = await this.dependencies.store.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: query.environmentId,
    });
    return record === null
      ? { type: "not_found" }
      : { type: "found", environment: record.environment };
  }

  async updateEnvironment(
    command: UpdateEnvironmentCommand,
  ): Promise<UpdateEnvironmentResult> {
    const current = await this.dependencies.store.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
    });
    if (current === null) return { type: "not_found" };
    if (current.environment.archivedAt !== null) {
      return {
        type: "version_conflict",
        message: `Environment ${command.environmentId} is archived and read-only`,
      };
    }
    if (command.name !== undefined && command.name !== null && command.name.trim().length === 0) {
      return { type: "invalid_request", message: "Environment name must not be empty" };
    }
    const next: Environment = {
      ...current.environment,
      ...(command.config !== undefined && { config: normalizeConfig(command.config) }),
      ...(command.description !== undefined && { description: command.description }),
      ...(command.metadata !== undefined && {
        metadata: patchMetadata(current.environment.metadata, command.metadata),
      }),
      ...(command.name !== undefined && command.name !== null && { name: command.name }),
      updatedAt: this.dependencies.clock.now().toISOString(),
    };
    if (command.scope !== undefined) {
      if (command.scope === null) delete next.scope;
      else next.scope = command.scope;
    }
    if (command.openma !== undefined) {
      const openma = patchOpenMa(current.environment.openma, command.openma);
      if (openma === undefined) delete next.openma;
      else next.openma = openma;
    }
    if (command.config !== undefined) {
      const invalidNetworking = validateEnvironmentNetworking(next.config);
      if (invalidNetworking !== null) {
        return { type: "invalid_request", message: invalidNetworking };
      }
    }
    const conflict = openMaConflict(next.config, next.openma, command.openma);
    if (conflict !== null) return { type: "invalid_request", message: conflict };
    const replaced = await this.dependencies.store.replace({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
      expectedRevision: current.revision,
      next,
    });
    if (replaced.type === "not_found") return { type: "not_found" };
    if (replaced.type === "revision_conflict") {
      return {
        type: "version_conflict",
        message: `Environment changed concurrently at revision ${replaced.actualRevision}`,
      };
    }
    return { type: "updated", environment: replaced.record.environment };
  }

  async listEnvironments(
    query: ListEnvironmentsQuery,
  ): Promise<ListEnvironmentsResult> {
    const position =
      query.cursor === undefined ? undefined : decodeEnvironmentCursor(query.cursor);
    if (position === null) {
      return { type: "invalid_request", message: "Invalid environments page cursor" };
    }
    const pageSize = Math.min(
      Math.max(query.pageSize ?? DEFAULT_PAGE_SIZE, 1),
      MAX_PAGE_SIZE,
    );
    const records = await this.dependencies.store.list({
      workspaceId: this.dependencies.workspaceId,
      limit: pageSize + 1,
      includeArchived: query.includeArchived ?? false,
      ...(position !== undefined && { position }),
    });
    const hasMore = records.length > pageSize;
    const selected = hasMore ? records.slice(0, pageSize) : records;
    const environments = selected.map((record) => record.environment);
    const last = environments[environments.length - 1];
    return {
      type: "page",
      page: {
        environments,
        nextCursor:
          hasMore && last !== undefined ? encodeEnvironmentCursor(last) : null,
      },
    };
  }

  async deleteEnvironment(
    command: DeleteEnvironmentCommand,
  ): Promise<DeleteEnvironmentResult> {
    const result = await this.dependencies.store.delete({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
    });
    return result.type === "not_found"
      ? { type: "not_found" }
      : { type: "deleted", environmentId: command.environmentId };
  }

  async archiveEnvironment(
    command: ArchiveEnvironmentCommand,
  ): Promise<ArchiveEnvironmentResult> {
    const result = await this.dependencies.store.archive({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
      archivedAt: this.dependencies.clock.now().toISOString(),
    });
    return result.type === "not_found"
      ? { type: "not_found" }
      : { type: "archived", environment: result.record.environment };
  }
}
