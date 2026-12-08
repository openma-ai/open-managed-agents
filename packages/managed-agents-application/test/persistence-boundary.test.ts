import { describe, expect, it } from "vitest";

const appPersistencePortSources = import.meta.glob("../src/**/persistence.ts", {
  eager: true,
  import: "default",
  query: "?raw",
}) as Record<string, string>;

const persistencePortSources = import.meta.glob(
  "../../managed-agents-ports/src/**/persistence.ts",
  {
    eager: true,
    import: "default",
    query: "?raw",
  },
) as Record<string, string>;

describe("Managed Agents persistence port boundary", () => {
  it("keeps persistence ports out of managed-agents-application", () => {
    expect(Object.keys(appPersistencePortSources).sort()).toEqual([]);
  });

  it("is owned by managed-agents-ports and stays protocol independent", () => {
    expect(Object.keys(persistencePortSources).sort()).toEqual([
      "../../managed-agents-ports/src/credentials/persistence.ts",
      "../../managed-agents-ports/src/deployment-runs/persistence.ts",
      "../../managed-agents-ports/src/deployments/persistence.ts",
      "../../managed-agents-ports/src/dreams/persistence.ts",
      "../../managed-agents-ports/src/environment-work/persistence.ts",
      "../../managed-agents-ports/src/environments/persistence.ts",
      "../../managed-agents-ports/src/files/persistence.ts",
      "../../managed-agents-ports/src/memories/persistence.ts",
      "../../managed-agents-ports/src/memory-stores/persistence.ts",
      "../../managed-agents-ports/src/session-resources/persistence.ts",
      "../../managed-agents-ports/src/session-thread-events/persistence.ts",
      "../../managed-agents-ports/src/session-threads/persistence.ts",
      "../../managed-agents-ports/src/skills/persistence.ts",
      "../../managed-agents-ports/src/tunnels/persistence.ts",
      "../../managed-agents-ports/src/user-profiles/persistence.ts",
      "../../managed-agents-ports/src/vaults/persistence.ts",
    ]);

    for (const source of Object.values(persistencePortSources)) {
      const externalImports = [...source.matchAll(/from ["']([^"']+)["']/g)]
        .map((match) => match[1])
        .filter((specifier) => !specifier?.startsWith("."));
      expect(externalImports.every((specifier) =>
        specifier === "@open-managed-agents/agent-store"
        || specifier === "@open-managed-agents/credential-store"
        || specifier === "@open-managed-agents/deployment-store"
        || specifier === "@open-managed-agents/deployment-run-store"
        || specifier === "@open-managed-agents/dream-store"
        || specifier === "@open-managed-agents/environment-store"
        || specifier === "@open-managed-agents/environment-work-store"
        || specifier === "@open-managed-agents/file-store"
        || specifier === "@open-managed-agents/memory-store-store"
        || specifier === "@open-managed-agents/memory-document-store"
        || specifier === "@open-managed-agents/session-event-store"
        || specifier === "@open-managed-agents/session-resource-store"
        || specifier === "@open-managed-agents/session-store"
        || specifier === "@open-managed-agents/session-thread-store"
        || specifier === "@open-managed-agents/skill-store"
        || specifier === "@open-managed-agents/tunnel-store"
        || specifier === "@open-managed-agents/user-profile-store"
        || specifier === "@open-managed-agents/vault-store",
      )).toBe(true);
      expect(source).not.toMatch(/@open-managed-agents\/(?:agent|credential|deployment(?:-run)?|dream|environment|file|session(?:-event)?|vault)-store-(?:memory|sql)/);
      expect(source).not.toMatch(/@open-managed-agents\/memory-store-store-(?:memory|sql)/);
      expect(source).not.toMatch(/@open-managed-agents\/memory-document-store-(?:memory|sql)/);
      expect(source).not.toMatch(/@open-managed-agents\/skill-store-(?:memory|sql)/);
      expect(source).not.toMatch(/@open-managed-agents\/tunnel-store-(?:memory|sql)/);
      expect(source).not.toMatch(/@open-managed-agents\/user-profile-store-(?:memory|sql)/);
      expect(source).not.toMatch(/@open-managed-agents\/environment-work-store-(?:memory|sql)/);
      expect(source).not.toMatch(/@open-managed-agents\/session-thread-store-(?:memory|sql)/);
      expect(source).not.toMatch(/@open-managed-agents\/session-resource-store-(?:memory|sql)/);
      expect(source).not.toMatch(/@open-managed-agents\/(?:managed-agents-api|managed-agents-application)/);
      expect(source).not.toMatch(/@anthropic-ai\/sdk/);
      expect(source).not.toMatch(/from ["']hono["']/);
      expect(source).not.toMatch(/from ["']zod["']/);
      expect(source).not.toMatch(/\b(?:Drizzle|D1|Postgres|SQLite|SQL)\b/);
      expect(source).not.toMatch(/\b(?:any|unknown)\b/);
      expect(source).not.toMatch(/^\s*[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]*\??\s*:/m);
    }
  });
});
