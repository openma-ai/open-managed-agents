import { describe, expect, it } from "vitest";
import appPortsRootSource from "../src/ports.ts?raw";

const appInboundPortSources = import.meta.glob("../src/**/port.ts", {
  eager: true,
  import: "default",
  query: "?raw",
}) as Record<string, string>;

const appResourcePortSources = import.meta.glob("../src/ports/*.ts", {
  eager: true,
  import: "default",
  query: "?raw",
}) as Record<string, string>;

const inboundPortSources = import.meta.glob("../../managed-agents-ports/src/**/port.ts", {
  eager: true,
  import: "default",
  query: "?raw",
}) as Record<string, string>;

const resourcePortSources = import.meta.glob("../../managed-agents-ports/src/ports/*.ts", {
  eager: true,
  import: "default",
  query: "?raw",
}) as Record<string, string>;

describe("Managed Agents inbound port boundary", () => {
  it("keeps application-local port modules as type-only compatibility facades", () => {
    expect(appPortsRootSource.trim()).toBe(
      `// Compatibility surface. @open-managed-agents/managed-agents-ports owns all inbound ports.\n` +
        `export type * from "@open-managed-agents/managed-agents-ports/ports";`,
    );

    expect(Object.keys(appInboundPortSources).sort()).toEqual([
      "../src/agents/port.ts",
    ]);
    expect(appInboundPortSources["../src/agents/port.ts"]?.trim()).toBe(
      `// Compatibility surface. @open-managed-agents/managed-agents-ports owns this port.\n` +
        `export type * from "@open-managed-agents/managed-agents-ports/agents-port";`,
    );

    expect(Object.keys(appResourcePortSources).sort()).toEqual(
      Object.keys(resourcePortSources)
        .map((path) =>
          path.replace("../../managed-agents-ports/src/ports/", "../src/ports/"),
        )
        .sort(),
    );
    for (const [path, source] of Object.entries(appResourcePortSources)) {
      const name = path.slice(path.lastIndexOf("/") + 1, -3);
      expect(source.trim(), path).toBe(
        `// Compatibility surface. @open-managed-agents/managed-agents-ports owns this port.\n` +
          `export type * from "@open-managed-agents/managed-agents-ports/ports/${name}";`,
      );
    }
  });

  it("is owned by managed-agents-ports and contains only semantic use-case types", () => {
    expect(Object.keys(inboundPortSources).sort()).toEqual([
      "../../managed-agents-ports/src/agents/port.ts",
      "../../managed-agents-ports/src/dreams/port.ts",
      "../../managed-agents-ports/src/session-execution/port.ts",
    ]);
    expect(Object.keys(resourcePortSources).sort()).toEqual([
      "../../managed-agents-ports/src/ports/agents.ts",
      "../../managed-agents-ports/src/ports/cap-cli-device-flow.ts",
      "../../managed-agents-ports/src/ports/common.ts",
      "../../managed-agents-ports/src/ports/credentials.ts",
      "../../managed-agents-ports/src/ports/deployment-runs.ts",
      "../../managed-agents-ports/src/ports/deployments.ts",
      "../../managed-agents-ports/src/ports/dreams.ts",
      "../../managed-agents-ports/src/ports/environment-work.ts",
      "../../managed-agents-ports/src/ports/environments.ts",
      "../../managed-agents-ports/src/ports/files.ts",
      "../../managed-agents-ports/src/ports/mcp-oauth.ts",
      "../../managed-agents-ports/src/ports/memories.ts",
      "../../managed-agents-ports/src/ports/memory-stores.ts",
      "../../managed-agents-ports/src/ports/memory-versions.ts",
      "../../managed-agents-ports/src/ports/models.ts",
      "../../managed-agents-ports/src/ports/session-events.ts",
      "../../managed-agents-ports/src/ports/session-resources.ts",
      "../../managed-agents-ports/src/ports/session-thread-events.ts",
      "../../managed-agents-ports/src/ports/session-threads.ts",
      "../../managed-agents-ports/src/ports/sessions.ts",
      "../../managed-agents-ports/src/ports/skill-versions.ts",
      "../../managed-agents-ports/src/ports/skills.ts",
      "../../managed-agents-ports/src/ports/tunnel-certificates.ts",
      "../../managed-agents-ports/src/ports/tunnels.ts",
      "../../managed-agents-ports/src/ports/user-profiles.ts",
      "../../managed-agents-ports/src/ports/vaults.ts",
    ]);

    for (const source of [
      ...Object.values(inboundPortSources),
      ...Object.values(resourcePortSources),
    ]) {
      expect(source).not.toMatch(/from ["'](?!\.)/);
      expect(source).not.toMatch(/@anthropic-ai\/sdk/);
      expect(source).not.toMatch(/\b(?:Request|Response|Headers|Hono|Zod)\b/);
      expect(source).not.toMatch(/(?:Http|http)[A-Z]/);
      expect(source).not.toMatch(/\b(?:Drizzle|D1|Postgres|SQLite|SQL)\b/);
      expect(source).not.toMatch(/\b(?:any|unknown)\b/);
      expect(source).not.toMatch(/^\s*[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]*\??\s*:/m);
    }
  });

  it("makes semantic cursor rejection explicit on every list port", () => {
    const cursorResults = [
      ["../../managed-agents-ports/src/ports/deployment-runs.ts", "ListDeploymentRunsResult"],
      ["../../managed-agents-ports/src/ports/deployments.ts", "ListDeploymentsResult"],
      ["../../managed-agents-ports/src/ports/dreams.ts", "ListDreamsResult"],
      ["../../managed-agents-ports/src/ports/environment-work.ts", "ListEnvironmentWorkResult"],
      ["../../managed-agents-ports/src/ports/skill-versions.ts", "ListSkillVersionsResult"],
      ["../../managed-agents-ports/src/ports/skills.ts", "ListSkillsResult"],
      ["../../managed-agents-ports/src/ports/tunnel-certificates.ts", "ListTunnelCertificatesResult"],
      ["../../managed-agents-ports/src/ports/tunnels.ts", "ListTunnelsResult"],
    ] as const;

    for (const [path, resultName] of cursorResults) {
      const source = resourcePortSources[path];
      expect(source).toBeDefined();
      const declaration = source?.match(
        new RegExp(
          `export type ${resultName}\\s*=[\\s\\S]*?(?=\\nexport (?:type|interface))`,
        ),
      )?.[0];
      expect(declaration, resultName).toContain(
        '{ type: "invalid_request"; message: string }',
      );
    }
  });
});
