import { describe, expect, it } from "vitest";
import type { Environment } from "@open-managed-agents/domain/environments";
import { mapManagedEnvironmentToHostToolConfig } from "../src/runtime/cf-host-tool-queue";

describe("CF host-tool queue environment networking mapping (#294/#296)", () => {
  it("maps camelCase domain limited networking to snake_case runtime environmentConfig", () => {
    const env: Environment = {
      id: "env_cf_1",
      archivedAt: null,
      createdAt: "2026-10-10T00:00:00.000Z",
      updatedAt: "2026-10-10T00:00:00.000Z",
      description: null,
      metadata: {},
      name: "limited-cf",
      config: {
        type: "cloud",
        networking: {
          type: "limited",
          allowedHosts: ["api.example.com", "*.docs.example.com"],
          allowMcpServers: false,
          allowPackageManagers: true,
        },
        packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
      },
    };

    expect(mapManagedEnvironmentToHostToolConfig(env)).toEqual({
      type: "cloud",
      networking: {
        type: "limited",
        allowed_hosts: ["api.example.com", "*.docs.example.com"],
        allow_mcp_servers: false,
        allow_package_managers: true,
      },
    });
  });

  it("maps unrestricted and self_hosted environments without imposing limited restrictions", () => {
    const unrestricted: Environment = {
      id: "env_cf_2",
      archivedAt: null,
      createdAt: "2026-10-10T00:00:00.000Z",
      updatedAt: "2026-10-10T00:00:00.000Z",
      description: null,
      metadata: {},
      name: "unrestricted-cf",
      config: {
        type: "cloud",
        networking: { type: "unrestricted" },
        packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
      },
    };
    const selfHosted: Environment = {
      ...unrestricted,
      id: "env_cf_3",
      config: { type: "self_hosted" },
    };

    expect(mapManagedEnvironmentToHostToolConfig(unrestricted)).toEqual({
      type: "cloud",
      networking: { type: "unrestricted" },
    });
    expect(mapManagedEnvironmentToHostToolConfig(selfHosted)).toEqual({
      type: "self_hosted",
    });
    const missingNetworking = {
      ...unrestricted,
      id: "env_cf_4",
      config: { type: "cloud" },
    } as unknown as Environment;
    expect(mapManagedEnvironmentToHostToolConfig(missingNetworking)).toEqual({
      type: "cloud",
      networking: { type: "unrestricted" },
    });
    expect(mapManagedEnvironmentToHostToolConfig(null)).toBeUndefined();
  });
});
