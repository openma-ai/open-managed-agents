import { describe, expect, it } from "vitest";
import type { Environment } from "@open-managed-agents/managed-agents-ports/domain/environment";
import { EnvironmentsApplicationService } from "../src/index";

interface StoredEnvironment {
  environment: Environment;
  revision: number;
}

class InMemoryEnvironmentPersistence {
  private readonly records = new Map<string, StoredEnvironment>();

  async insert(input: {
    workspaceId: string;
    environment: Environment;
  }): Promise<StoredEnvironment> {
    const record = { environment: structuredClone(input.environment), revision: 1 };
    this.records.set(`${input.workspaceId}:${input.environment.id}`, record);
    return structuredClone(record);
  }

  async find(input: {
    workspaceId: string;
    environmentId: string;
  }): Promise<StoredEnvironment | null> {
    const record = this.records.get(`${input.workspaceId}:${input.environmentId}`);
    return record === undefined ? null : structuredClone(record);
  }

  async replace(input: {
    workspaceId: string;
    environmentId: string;
    expectedRevision: number;
    next: Environment;
  }) {
    const key = `${input.workspaceId}:${input.environmentId}`;
    const current = this.records.get(key);
    if (current === undefined) return { type: "not_found" as const };
    if (current.revision !== input.expectedRevision) {
      return {
        type: "revision_conflict" as const,
        actualRevision: current.revision,
      };
    }
    const record = { environment: structuredClone(input.next), revision: current.revision + 1 };
    this.records.set(key, record);
    return { type: "replaced" as const, record: structuredClone(record) };
  }

  async archive(input: {
    workspaceId: string;
    environmentId: string;
    archivedAt: string;
  }) {
    const key = `${input.workspaceId}:${input.environmentId}`;
    const current = this.records.get(key);
    if (current === undefined) return { type: "not_found" as const };
    const record = {
      environment: {
        ...current.environment,
        archivedAt: input.archivedAt,
        updatedAt: input.archivedAt,
      },
      revision: current.revision + 1,
    };
    this.records.set(key, structuredClone(record));
    return { type: "archived" as const, record: structuredClone(record) };
  }

  async delete(input: { workspaceId: string; environmentId: string }) {
    return this.records.delete(`${input.workspaceId}:${input.environmentId}`)
      ? { type: "deleted" as const }
      : { type: "not_found" as const };
  }

  async list(input: {
    workspaceId: string;
    limit: number;
    includeArchived: boolean;
    position?: { createdAt: string; environmentId: string };
  }): Promise<StoredEnvironment[]> {
    return Array.from(this.records.entries())
      .filter(([key]) => key.startsWith(`${input.workspaceId}:`))
      .map(([, record]) => record)
      .filter((record) => input.includeArchived || record.environment.archivedAt === null)
      .filter(
        (record) =>
          input.position === undefined ||
          record.environment.createdAt > input.position.createdAt ||
          (record.environment.createdAt === input.position.createdAt &&
            record.environment.id > input.position.environmentId),
      )
      .sort(
        (left, right) =>
          left.environment.createdAt.localeCompare(right.environment.createdAt) ||
          left.environment.id.localeCompare(right.environment.id),
      )
      .slice(0, input.limit)
      .map((record) => structuredClone(record));
  }
}

describe("EnvironmentsApplicationService", () => {
  it("normalizes cloud defaults and applies nullable update fields", async () => {
    let now = new Date("2026-08-26T20:00:00.000Z");
    const service = new EnvironmentsApplicationService({
      workspaceId: "workspace_01",
      store: new InMemoryEnvironmentPersistence(),
      clock: { now: () => now },
      ids: { nextEnvironmentId: () => "env_01" },
    });

    const created = await service.createEnvironment({
      name: "Cloud runner",
      description: "Initial",
      metadata: { owner: "platform", obsolete: "remove" },
      scope: "organization",
      config: {
        type: "cloud",
        networking: {
          type: "limited",
          allowMcpServers: true,
          allowPackageManagers: true,
          allowedHosts: ["api.example.com"],
        },
        packages: { apt: ["git"], npm: ["tsx"] },
      },
    });
    now = new Date("2026-08-26T21:00:00.000Z");
    const updated = await service.updateEnvironment({
      environmentId: "env_01",
      description: null,
      metadata: { owner: "runtime", obsolete: null },
      name: null,
      scope: null,
    });

    expect(created).toMatchObject({
      type: "created",
      environment: {
        id: "env_01",
        config: {
          type: "cloud",
          networking: {
            type: "limited",
            allowMcpServers: true,
            allowPackageManagers: true,
            allowedHosts: ["api.example.com"],
          },
          packages: {
            apt: ["git"],
            cargo: [],
            gem: [],
            go: [],
            npm: ["tsx"],
            pip: [],
          },
        },
      },
    });
    expect(updated).toMatchObject({
      type: "updated",
      environment: {
        name: "Cloud runner",
        description: null,
        metadata: { owner: "runtime" },
        updatedAt: "2026-08-26T21:00:00.000Z",
      },
    });
    if (updated.type === "updated") {
      expect(updated.environment).not.toHaveProperty("scope");
    }
  });

  it("pages, archives, and deletes inside the workspace", async () => {
    let now = new Date("2026-08-26T20:00:00.000Z");
    let nextId = 0;
    const service = new EnvironmentsApplicationService({
      workspaceId: "workspace_01",
      store: new InMemoryEnvironmentPersistence(),
      clock: { now: () => now },
      ids: { nextEnvironmentId: () => `env_0${++nextId}` },
    });
    await service.createEnvironment({ name: "First" });
    now = new Date("2026-08-26T21:00:00.000Z");
    await service.createEnvironment({ name: "Second", config: { type: "self_hosted" } });

    const first = await service.listEnvironments({ pageSize: 1 });
    if (first.type !== "page") throw new Error("expected environment page");
    await expect(
      service.listEnvironments({ pageSize: 1, cursor: first.page.nextCursor ?? undefined }),
    ).resolves.toMatchObject({
      type: "page",
      page: { environments: [{ id: "env_02" }], nextCursor: null },
    });
    now = new Date("2026-08-26T22:00:00.000Z");
    await expect(service.archiveEnvironment({ environmentId: "env_01" })).resolves.toMatchObject({
      type: "archived",
      environment: { archivedAt: "2026-08-26T22:00:00.000Z" },
    });
    await expect(service.deleteEnvironment({ environmentId: "env_01" })).resolves.toEqual({
      type: "deleted",
      environmentId: "env_01",
    });
  });

  it("stores, keeps, and clears the OpenMA sandbox image selection", async () => {
    let nextId = 0;
    const service = new EnvironmentsApplicationService({
      workspaceId: "workspace_01",
      store: new InMemoryEnvironmentPersistence(),
      clock: { now: () => new Date("2026-08-26T22:00:00.000Z") },
      ids: { nextEnvironmentId: () => `env_0${++nextId}` },
    });
    const plain = await service.createEnvironment({ name: "Plain" });
    if (plain.type !== "created") throw new Error("expected created");
    expect(plain.environment).not.toHaveProperty("openma");

    const selected = await service.createEnvironment({
      name: "Analytics",
      openma: { sandboxImage: "analytics" },
    });
    expect(selected).toMatchObject({ environment: { openma: { sandboxImage: "analytics" } } });

    const renamed = await service.updateEnvironment({ environmentId: "env_02", name: "Renamed" });
    expect(renamed).toMatchObject({ environment: { name: "Renamed", openma: { sandboxImage: "analytics" } } });

    const cleared = await service.updateEnvironment({
      environmentId: "env_02",
      openma: { sandboxImage: null },
    });
    if (cleared.type !== "updated") throw new Error("expected updated");
    expect(cleared.environment).not.toHaveProperty("openma");

    await expect(service.createEnvironment({
      name: "Self hosted",
      config: { type: "self_hosted" },
      openma: { sandboxImage: "analytics" },
    })).resolves.toEqual({
      type: "invalid_request",
      message: "_oma.sandbox_image is only supported for cloud environments",
    });
    await service.updateEnvironment({ environmentId: "env_02", openma: { sandboxImage: "analytics" } });
    await expect(service.updateEnvironment({
      environmentId: "env_02",
      config: { type: "self_hosted" },
    })).resolves.toMatchObject({ type: "invalid_request" });
  });

  it("attaches a self_hosted environment to a Runtime with an env overlay", async () => {
    let nextId = 0;
    const service = new EnvironmentsApplicationService({
      workspaceId: "workspace_01",
      store: new InMemoryEnvironmentPersistence(),
      clock: { now: () => new Date("2026-08-26T22:00:00.000Z") },
      ids: { nextEnvironmentId: () => `env_0${++nextId}` },
    });

    const attached = await service.createEnvironment({
      name: "Laptop",
      config: { type: "self_hosted" },
      openma: { runtime: { runtimeId: "rt_1", env: { NODE_ENV: "development" } } },
    });
    expect(attached).toMatchObject({
      type: "created",
      environment: { openma: { runtime: { runtimeId: "rt_1", env: { NODE_ENV: "development" } } } },
    });

    // Replace semantics: a new attachment without env clears the old overlay.
    const moved = await service.updateEnvironment({
      environmentId: "env_01",
      openma: { runtime: { runtimeId: "rt_2" } },
    });
    expect(moved).toMatchObject({
      environment: { openma: { runtime: { runtimeId: "rt_2", env: {} } } },
    });

    const detached = await service.updateEnvironment({
      environmentId: "env_01",
      openma: { runtime: null },
    });
    if (detached.type !== "updated") throw new Error("expected updated");
    expect(detached.environment).not.toHaveProperty("openma");

    // Sandbox XOR Runtime: a cloud environment cannot attach a Runtime.
    await expect(service.createEnvironment({
      name: "Cloud",
      openma: { runtime: { runtimeId: "rt_1" } },
    })).resolves.toEqual({
      type: "invalid_request",
      message: "_oma.runtime is only supported for self_hosted environments",
    });
    await expect(service.createEnvironment({
      name: "Bad env",
      config: { type: "self_hosted" },
      openma: { runtime: { runtimeId: "rt_1", env: { "BAD-NAME": "x" } } },
    })).resolves.toEqual({
      type: "invalid_request",
      message: "_oma.runtime.env has an invalid variable name: BAD-NAME",
    });
    await expect(service.createEnvironment({
      name: "Blank",
      config: { type: "self_hosted" },
      openma: { runtime: { runtimeId: "  " } },
    })).resolves.toMatchObject({ type: "invalid_request" });
  });

  it("defaults placement to host and validates sandbox placement on create/update", async () => {
    const service = new EnvironmentsApplicationService({
      workspaceId: "workspace_01", store: new InMemoryEnvironmentPersistence(),
      clock: { now: () => new Date("2026-11-05T00:00:00Z") }, ids: { nextEnvironmentId: () => "env_placement" },
    });
    expect(await service.createEnvironment({ name: "host", config: { type: "self_hosted" }, openma: { runtime: { runtimeId: "rt_1" } } }))
      .toMatchObject({ type: "created", environment: { openma: { runtime: { placement: "host" } } } });
    expect(await service.updateEnvironment({ environmentId: "env_placement", openma: { runtime: { runtimeId: "rt_1", placement: "sandbox" } } }))
      .toMatchObject({ type: "updated", environment: { openma: { runtime: { placement: "sandbox" } } } });
    for (const placement of ["sandbox", "host"] as const) {
      // Raw malformed JSON (including null) is covered by the API contract suite.
      // Here even well-typed directory mappings must be rejected by the application.
      for (const directories of [[], [{ hostPath: "/srv/project", mountPath: "/workspace" }]]) {
        const openma = { runtime: { runtimeId: "rt_1", placement, directories } };
        expect(await service.createEnvironment({ name: "bad", config: { type: "self_hosted" }, openma }))
          .toMatchObject({ type: "invalid_request", message: expect.stringContaining("directories") });
        expect(await service.updateEnvironment({ environmentId: "env_placement", openma }))
          .toMatchObject({ type: "invalid_request", message: expect.stringContaining("directories") });
      }
    }
    expect(await service.updateEnvironment({ environmentId: "env_placement", config: { type: "cloud" } }))
      .toMatchObject({ type: "invalid_request" });
  });

  it("stores, preserves, updates, and clears _oma.env while rejecting invalid or reserved names", async () => {
    let nextId = 0;
    const service = new EnvironmentsApplicationService({
      workspaceId: "workspace_01",
      store: new InMemoryEnvironmentPersistence(),
      clock: { now: () => new Date("2026-08-26T22:00:00.000Z") },
      ids: { nextEnvironmentId: () => `env_0${++nextId}` },
    });

    const created = await service.createEnvironment({
      name: "Cloud with plain env",
      openma: { env: { APP_ENV: "staging", LOG_LEVEL: "debug" } },
    });
    expect(created).toMatchObject({
      type: "created",
      environment: {
        openma: { env: { APP_ENV: "staging", LOG_LEVEL: "debug" } },
      },
    });

    // Unrelated updates preserve _oma.env.
    const renamed = await service.updateEnvironment({
      environmentId: "env_01",
      name: "Cloud renamed",
    });
    expect(renamed).toMatchObject({
      type: "updated",
      environment: {
        name: "Cloud renamed",
        openma: { env: { APP_ENV: "staging", LOG_LEVEL: "debug" } },
      },
    });

    // Updating _oma.env replaces the map.
    const replaced = await service.updateEnvironment({
      environmentId: "env_01",
      openma: { env: { APP_ENV: "production" } },
    });
    expect(replaced).toMatchObject({
      type: "updated",
      environment: { openma: { env: { APP_ENV: "production" } } },
    });

    // Clearing via null or empty object removes _oma.env (and omits empty _oma).
    const clearedNull = await service.updateEnvironment({
      environmentId: "env_01",
      openma: { env: null },
    });
    if (clearedNull.type !== "updated") throw new Error("expected updated");
    expect(clearedNull.environment).not.toHaveProperty("openma");

    await service.updateEnvironment({
      environmentId: "env_01",
      openma: { env: { FEATURE_X: "1" }, sandboxImage: "analytics" },
    });
    const clearedEmpty = await service.updateEnvironment({
      environmentId: "env_01",
      openma: { env: {} },
    });
    expect(clearedEmpty).toMatchObject({
      type: "updated",
      environment: { openma: { sandboxImage: "analytics" } },
    });
    if (clearedEmpty.type === "updated") {
      expect(clearedEmpty.environment.openma).not.toHaveProperty("env");
    }

    // Invalid and reserved variable names are rejected on create and update.
    for (const badName of [
      "1BAD",
      "BAD-NAME",
      "PATH",
      "CODEX_HOME",
      "OPENAI_API_KEY",
      "OMA_TOKEN",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "SSL_CERT_FILE",
      "NODE_EXTRA_CA_CERTS",
      "REQUESTS_CA_BUNDLE",
      "CURL_CA_BUNDLE",
    ]) {
      await expect(
        service.createEnvironment({ name: "Bad", openma: { env: { [badName]: "v" } } }),
      ).resolves.toMatchObject({ type: "invalid_request", message: expect.stringContaining(badName) });
      await expect(
        service.updateEnvironment({ environmentId: "env_01", openma: { env: { [badName]: "v" } } }),
      ).resolves.toMatchObject({ type: "invalid_request", message: expect.stringContaining(badName) });
    }

    // Reserved names are also rejected on _oma.runtime.env.
    await expect(
      service.createEnvironment({
        name: "Self hosted reserved",
        config: { type: "self_hosted" },
        openma: { runtime: { runtimeId: "rt_1", env: { OMA_SECRET: "x" } } },
      }),
    ).resolves.toMatchObject({
      type: "invalid_request",
      message: "_oma.runtime.env cannot use reserved variable name: OMA_SECRET",
    });
  });

  it("keeps an archived environment read-only", async () => {
    const persistence = new InMemoryEnvironmentPersistence();
    const service = new EnvironmentsApplicationService({
      workspaceId: "workspace_01",
      store: persistence,
      clock: { now: () => new Date("2026-08-26T22:00:00.000Z") },
      ids: { nextEnvironmentId: () => "env_01" },
    });
    await service.createEnvironment({ name: "Archived environment" });
    await service.archiveEnvironment({ environmentId: "env_01" });

    await expect(
      service.updateEnvironment({ environmentId: "env_01", name: "forbidden" }),
    ).resolves.toEqual({
      type: "version_conflict",
      message: "Environment env_01 is archived and read-only",
    });
  });
});
