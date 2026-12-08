import { describe, expect, it } from "vitest";
import packageJsonSource from "../package.json?raw";
import {
  CustomInvocationConflict,
  admitAllSessionCreates,
  admitAllSessionWork,
  projectionEventIdCollision,
  projectionEventIdCollisionWarning,
} from "../src/index";

const allPortSources = import.meta.glob("../src/**/*.ts", {
  eager: true,
  import: "default",
  query: "?raw",
}) as Record<string, string>;

const ALLOWED_EXTERNAL_PACKAGES = new Set([
  "@open-managed-agents/agent-store",
  "@open-managed-agents/credential-store",
  "@open-managed-agents/deployment-run-store",
  "@open-managed-agents/deployment-store",
  "@open-managed-agents/domain",
  "@open-managed-agents/dream-store",
  "@open-managed-agents/environment-store",
  "@open-managed-agents/environment-work-store",
  "@open-managed-agents/file-content-store",
  "@open-managed-agents/file-store",
  "@open-managed-agents/memory-document-store",
  "@open-managed-agents/memory-store-store",
  "@open-managed-agents/session-event-store",
  "@open-managed-agents/session-resource-store",
  "@open-managed-agents/session-runtime-contract",
  "@open-managed-agents/session-store",
  "@open-managed-agents/session-thread-store",
  "@open-managed-agents/skill-store",
  "@open-managed-agents/tunnel-store",
  "@open-managed-agents/user-profile-store",
  "@open-managed-agents/vault-store",
]);

/**
 * Only pure contract error types, tagged result constructors, and no-op
 * admit-all hooks may emit runtime JavaScript in this package.
 */
const ALLOWED_RUNTIME_MODULES: Record<string, RegExp[]> = {
  "../src/custom-tool-invocations.ts": [
    /^export class CustomInvocationConflict extends Error$/u,
  ],
  "../src/session-execution/projection-persistence.ts": [
    /^export function projectionEventIdCollision\(/u,
    /^export function projectionEventIdCollisionWarning\(/u,
  ],
  "../src/sessions/admission.ts": [
    /^export const admitAllSessionCreates:\s*SessionCreateAdmissionPort\s*=/u,
  ],
  "../src/sessions/work-admission.ts": [
    /^export const admitAllSessionWork:\s*SessionWorkAdmissionPort\s*=/u,
  ],
};

function isAllowedExternalSpecifier(specifier: string): boolean {
  if (ALLOWED_EXTERNAL_PACKAGES.has(specifier)) return true;
  if (specifier.startsWith("@open-managed-agents/domain/")) return true;
  if (specifier.startsWith("@open-managed-agents/session-runtime-contract/")) {
    return true;
  }
  return false;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/^\s*\/\/.*$/gmu, "");
}

describe("Managed Agents ports package purity boundary", () => {
  it("stays private and declares only pure contract/domain dependencies", () => {
    const manifest = JSON.parse(packageJsonSource) as {
      name: string;
      private?: boolean;
      dependencies?: Record<string, string>;
    };

    expect(manifest.name).toBe("@open-managed-agents/managed-agents-ports");
    expect(manifest.private).toBe(true);

    const declaredDeps = Object.keys(manifest.dependencies ?? {});
    expect(declaredDeps.length).toBeGreaterThan(0);
    for (const dep of declaredDeps) {
      expect(
        ALLOWED_EXTERNAL_PACKAGES.has(dep),
        `unapproved dependency in managed-agents-ports: ${dep}`,
      ).toBe(true);
    }
  });

  it("contains zero business implementations, zero runtime external imports, and zero forbidden dependencies", () => {
    const entries = Object.entries(allPortSources);
    expect(entries.length).toBeGreaterThan(0);

    for (const [path, rawSource] of entries) {
      const source = stripComments(rawSource);

      // Every external import/export must be on the pure contract allowlist
      // and must be type-only (`import type` / `export type`).
      const statements = [
        ...source.matchAll(
          /\b(import|export)\s+(type\s+)?(?:[\s\S]*?)\bfrom\s+["']([^"']+)["']/gu,
        ),
      ];
      for (const [, kind, typeKeyword, specifier] of statements) {
        if (!specifier || specifier.startsWith(".")) continue;
        expect(
          isAllowedExternalSpecifier(specifier),
          `${path}: forbidden external specifier "${specifier}"`,
        ).toBe(true);
        expect(
          typeKeyword,
          `${path}: external ${kind} from "${specifier}" must be type-only`,
        ).toBeTruthy();
      }

      // Dynamic or inline import() calls must never point outside allowed contracts.
      for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu)) {
        const specifier = match[1]!;
        if (!specifier.startsWith(".")) {
          expect(
            isAllowedExternalSpecifier(specifier),
            `${path}: forbidden inline import("${specifier}")`,
          ).toBe(true);
        }
      }

      // Forbidden packages, protocols, runtimes, and host globals.
      expect(source, path).not.toMatch(/@open-managed-agents\/managed-agents-(?:application|api|adapters-|app)/u);
      expect(source, path).not.toMatch(/@open-managed-agents\/(?:db-schema|sql-client|shared|platform-)/u);
      expect(source, path).not.toMatch(/@open-managed-agents\/[a-z-]+-store-(?:memory|sql)/u);
      expect(source, path).not.toMatch(/@anthropic-ai\/sdk|@earendil-works\/pi-ai|@openma\/common/u);
      expect(source, path).not.toMatch(/from\s+["'](?:hono|zod|drizzle-orm|better-sqlite3|postgres|effect|node:|cloudflare:)/u);
      expect(source, path).not.toMatch(/\b(?:fetch\s*\(|crypto\.|Date\.now|new\s+Date\b|console\.|process\.)/u);

      // No business services or use-case classes anywhere.
      expect(source, path).not.toMatch(/\bclass\s+[A-Z][A-Za-z0-9]*(?:Service|Application|Mcp|Admission)\b/u);

      if (path === "../src/index.ts") continue;

      // Enforce zero runtime declarations except the tiny allowlisted contract primitives.
      const runtimeDecls = [
        ...source.matchAll(
          /^(?:export\s+)?(?:abstract\s+)?(?:class|async\s+function|function|const|let|var|enum)\s+[^\n{;]+/gmu,
        ),
      ].map((m) => m[0].trim());

      const allowedPatterns = ALLOWED_RUNTIME_MODULES[path] ?? [];
      for (const decl of runtimeDecls) {
        expect(
          allowedPatterns.some((pattern) => pattern.test(decl)),
          `${path}: unexpected runtime declaration "${decl}" (business logic belongs in managed-agents-application)`,
        ).toBe(true);
      }
    }
  });

  it("provides pure no-op admit-all hooks and contract error constructors", async () => {
    await expect(
      admitAllSessionCreates.admit({
        workspaceId: "ws_1",
        agentId: "agent_1",
        environmentId: "env_1",
        isLocalRuntime: false,
      }),
    ).resolves.toEqual({ type: "admitted" });

    await expect(
      admitAllSessionWork.admit({
        kind: "turn",
        workspaceId: "ws_1",
        sessionId: "sess_1",
        isLocalRuntime: false,
      }),
    ).resolves.toEqual({ type: "allowed" });

    const conflict = new CustomInvocationConflict();
    expect(conflict).toBeInstanceOf(Error);
    expect(conflict.message).toContain("Custom invocation");

    const ids = ["evt_1"];
    const collision = projectionEventIdCollision(ids);
    ids.push("evt_2");
    expect(collision).toEqual({
      _tag: "ProjectionEventIdCollision",
      ok: false,
      reason: "collision",
      type: "event_id_collision",
      kept: "first",
      eventIds: ["evt_1"],
    });

    expect(
      projectionEventIdCollisionWarning({
        workspaceId: "ws_1",
        sessionId: "sess_1",
        collision,
      }),
    ).toEqual({
      ...collision,
      op: "session_runtime_projection.event_id_collision",
      workspaceId: "ws_1",
      sessionId: "sess_1",
    });
  });
});
