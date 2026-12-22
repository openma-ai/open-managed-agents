import type {
  EnvironmentCreateBody,
  EnvironmentListQuery,
  EnvironmentUpdateBody,
} from "../contracts/environments";
import type {
  ArchiveEnvironmentCommand,
  CreateEnvironmentCommand,
  DeleteEnvironmentCommand,
  EnvironmentConfigInput,
  EnvironmentConfigView,
  EnvironmentPackagesInput,
  EnvironmentPackagesView,
  EnvironmentView,
  ListEnvironmentsQuery,
  RetrieveEnvironmentQuery,
  UpdateEnvironmentCommand,
} from "../ports/environments";

export function toArchiveEnvironmentCommand(
  environmentId: string,
): ArchiveEnvironmentCommand {
  return { environmentId };
}

export function toDeleteEnvironmentCommand(
  environmentId: string,
): DeleteEnvironmentCommand {
  return { environmentId };
}

export function toRetrieveEnvironmentQuery(
  environmentId: string,
): RetrieveEnvironmentQuery {
  return { environmentId };
}

function toPackagesInput(
  packages: NonNullable<
    Extract<NonNullable<EnvironmentCreateBody["config"]>, { type: "cloud" }>["packages"]
  >,
): EnvironmentPackagesInput {
  return {
    ...(packages.apt !== undefined && { apt: packages.apt }),
    ...(packages.cargo !== undefined && { cargo: packages.cargo }),
    ...(packages.gem !== undefined && { gem: packages.gem }),
    ...(packages.go !== undefined && { go: packages.go }),
    ...(packages.npm !== undefined && { npm: packages.npm }),
    ...(packages.pip !== undefined && { pip: packages.pip }),
  };
}

function toConfigInput(
  config: NonNullable<EnvironmentCreateBody["config"]>,
): EnvironmentConfigInput {
  if (config.type === "self_hosted") return { type: config.type };
  return {
    type: config.type,
    ...(config.networking !== undefined && {
      networking:
        config.networking === null
          ? null
          : config.networking.type === "unrestricted"
            ? { type: config.networking.type }
            : {
                type: config.networking.type,
                ...(config.networking.allow_mcp_servers !== undefined && {
                  allowMcpServers: config.networking.allow_mcp_servers,
                }),
                ...(config.networking.allow_package_managers !== undefined && {
                  allowPackageManagers:
                    config.networking.allow_package_managers,
                }),
                ...(config.networking.allowed_hosts !== undefined && {
                  allowedHosts: config.networking.allowed_hosts,
                }),
              },
    }),
    ...(config.packages !== undefined && {
      packages:
        config.packages === null ? null : toPackagesInput(config.packages),
    }),
  };
}

function toOpenMaInput(
  extension: NonNullable<EnvironmentCreateBody["_oma"]>,
): NonNullable<CreateEnvironmentCommand["openma"]> {
  return {
    ...(extension.sandbox_image !== undefined && {
      sandboxImage: extension.sandbox_image,
    }),
    ...(extension.env !== undefined && {
      env: extension.env === null ? null : { ...extension.env },
    }),
    ...(extension.runtime !== undefined && {
      runtime: extension.runtime === null
        ? null
        : { runtimeId: extension.runtime.runtime_id, placement: extension.runtime.placement ?? "host", env: extension.runtime.env ?? {} },
    }),
  };
}

export function toCreateEnvironmentCommand(
  body: EnvironmentCreateBody,
): CreateEnvironmentCommand {
  return {
    name: body.name,
    ...(body.config !== undefined && {
      config: body.config === null ? null : toConfigInput(body.config),
    }),
    ...(body.description !== undefined && { description: body.description }),
    ...(body.metadata !== undefined && { metadata: body.metadata }),
    ...(body.scope !== undefined && { scope: body.scope }),
    ...(body._oma !== undefined && { openma: toOpenMaInput(body._oma) }),
  };
}

export function toUpdateEnvironmentCommand(
  environmentId: string,
  body: EnvironmentUpdateBody,
): UpdateEnvironmentCommand {
  return {
    environmentId,
    ...(body.config !== undefined && {
      config: body.config === null ? null : toConfigInput(body.config),
    }),
    ...(body.description !== undefined && { description: body.description }),
    ...(body.metadata !== undefined && { metadata: body.metadata }),
    ...(body.name !== undefined && { name: body.name }),
    ...(body.scope !== undefined && { scope: body.scope }),
    ...(body._oma !== undefined && { openma: toOpenMaInput(body._oma) }),
  };
}

export function toListEnvironmentsQuery(
  query: EnvironmentListQuery,
): ListEnvironmentsQuery {
  return {
    ...(query.limit !== undefined && { pageSize: query.limit }),
    ...(query.page != null && { cursor: query.page }),
    ...(query.include_archived !== undefined && {
      includeArchived: query.include_archived,
    }),
  };
}

function fromOpenMa(openma: NonNullable<EnvironmentView["openma"]>): object {
  return {
    ...(openma.sandboxImage !== undefined && { sandbox_image: openma.sandboxImage }),
    ...(openma.env !== undefined &&
      Object.keys(openma.env).length > 0 && { env: { ...openma.env } }),
    ...(openma.runtime !== undefined && {
      runtime: { runtime_id: openma.runtime.runtimeId, placement: openma.runtime.placement ?? "host", env: openma.runtime.env },
    }),
  };
}

function fromPackages(packages: EnvironmentPackagesView): object {
  return {
    type: "packages",
    apt: packages.apt,
    cargo: packages.cargo,
    gem: packages.gem,
    go: packages.go,
    npm: packages.npm,
    pip: packages.pip,
  };
}

function fromConfig(config: EnvironmentConfigView): object {
  if (config.type === "self_hosted") return { type: config.type };
  return {
    type: config.type,
    networking:
      config.networking.type === "unrestricted"
        ? { type: config.networking.type }
        : {
            type: config.networking.type,
            allow_mcp_servers: config.networking.allowMcpServers,
            allow_package_managers: config.networking.allowPackageManagers,
            allowed_hosts: config.networking.allowedHosts,
          },
    packages: fromPackages(config.packages),
  };
}

export function toEnvironmentResponse(environment: EnvironmentView): object {
  return {
    id: environment.id,
    archived_at: environment.archivedAt,
    config: fromConfig(environment.config),
    created_at: environment.createdAt,
    description: environment.description,
    metadata: environment.metadata,
    name: environment.name,
    type: "environment",
    updated_at: environment.updatedAt,
    ...(environment.scope !== undefined && { scope: environment.scope }),
    // OpenMA extension: emitted only when set, so CMA clients see no change.
    ...(environment.openma !== undefined &&
      Object.keys(environment.openma).length > 0 && { _oma: fromOpenMa(environment.openma) }),
  };
}
