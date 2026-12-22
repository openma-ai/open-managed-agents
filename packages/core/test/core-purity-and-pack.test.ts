import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageRoot, "..", "..");
const distDir = path.join(packageRoot, "dist");
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else out.push(full);
  }
  return out;
}

describe("@openma/core package purity, packed artifact, and isolated consumer boundary", () => {
  it("declares public OIDC metadata and zero runtime external dependencies", () => {
    const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
      name: string;
      private?: boolean;
      publishConfig?: { access?: string };
      repository?: { url?: string; directory?: string };
      files?: string[];
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };

    expect(manifest.name).toBe("@openma/core");
    expect(manifest.private).not.toBe(true);
    expect(manifest.publishConfig?.access).toBe("public");
    expect(manifest.repository?.url).toBe("https://github.com/openma-ai/open-managed-agents");
    expect(manifest.repository?.directory).toBe("packages/core");
    expect(manifest.files).toContain("dist");

    expect(Object.keys(manifest.dependencies ?? {})).toEqual([]);
    expect(Object.keys(manifest.peerDependencies ?? {})).toEqual([]);
    expect(Object.keys(manifest.optionalDependencies ?? {})).toEqual([]);
  });

  it("emits self-contained dist JS and .d.ts with zero private specifiers, zero external deps, and zero wallet/billing code", () => {
    expect(existsSync(path.join(distDir, "index.js"))).toBe(true);
    expect(existsSync(path.join(distDir, "index.d.ts"))).toBe(true);

    const files = collectFiles(distDir).filter((f) => f.endsWith(".js") || f.endsWith(".d.ts"));
    expect(files.length).toBeGreaterThan(0);

    const forbiddenWalletRe =
      /\b(?:wallet|stripe|top_?up|credit_ledger|credit_balance|invoice|subscription|chargeCustomer|cf-billing|USAGE_METER|SessionUsageMeterPort)\b/iu;

    for (const file of files) {
      const rel = path.relative(packageRoot, file);
      const content = readFileSync(file, "utf8");

      expect(content, `${rel} leaked @open-managed-agents/ specifier`).not.toContain(
        "@open-managed-agents/",
      );
      expect(content, `${rel} contains wallet/billing code`).not.toMatch(forbiddenWalletRe);
      expect(content, `${rel} contains business service class`).not.toMatch(
        /\bclass\s+[A-Z][A-Za-z0-9]*(?:Service|Application|Admission|Store)\b/u,
      );

      for (const match of content.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/gu)) {
        const specifier = match[1]!;
        expect(
          specifier.startsWith("."),
          `${rel}: unexpected external specifier "${specifier}" in @openma/core`,
        ).toBe(true);
      }
    }
  });

  it("exports only the allowlisted pure no-op admission hooks and contract errors at runtime", async () => {
    const mod = (await import(pathToFileURL(path.join(distDir, "index.js")).href)) as Record<
      string,
      unknown
    >;

    expect(Object.keys(mod).sort()).toEqual([
      "CustomInvocationConflict",
      "SessionBudgetReachedError",
      "admitAllSessionCreates",
      "admitAllSessionWork",
      "projectionEventIdCollision",
      "projectionEventIdCollisionWarning",
    ]);

    const admitAllCreates = mod.admitAllSessionCreates as {
      admit(input: Record<string, unknown>): Promise<unknown>;
    };
    await expect(
      admitAllCreates.admit({
        workspaceId: "ws_1",
        agentId: "agent_1",
        environmentId: "env_1",
        isLocalRuntime: false,
      }),
    ).resolves.toEqual({ type: "admitted" });

    const admitAllWork = mod.admitAllSessionWork as {
      admit(input: Record<string, unknown>): Promise<unknown>;
    };
    await expect(
      admitAllWork.admit({
        kind: "turn",
        workspaceId: "ws_1",
        sessionId: "sess_1",
        isLocalRuntime: false,
      }),
    ).resolves.toEqual({ type: "allowed" });

    const CustomInvocationConflictCtor = mod.CustomInvocationConflict as new () => Error;
    expect(new CustomInvocationConflictCtor()).toBeInstanceOf(Error);

    const SessionBudgetReachedErrorCtor = mod.SessionBudgetReachedError as new () => Error;
    const budgetErr = new SessionBudgetReachedErrorCtor();
    expect(budgetErr).toBeInstanceOf(Error);
    expect(budgetErr.name).toBe("SessionBudgetReachedError");
  });

  it("packs cleanly via npm pack --dry-run --json with all declared entrypoints", () => {
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    const raw = execFileSync(npmBin, ["pack", "--dry-run", "--json"], {
      cwd: packageRoot,
      encoding: "utf8",
    });
    const parsed = JSON.parse(raw.slice(raw.indexOf("["))) as Array<{
      name: string;
      files: Array<{ path: string }>;
    }>;
    const packedPaths = new Set(parsed[0]!.files.map((f) => f.path));

    expect(parsed[0]!.name).toBe("@openma/core");
    expect(packedPaths.has("package.json")).toBe(true);
    expect(packedPaths.has("README.md")).toBe(true);
    expect(packedPaths.has("dist/index.js")).toBe(true);
    expect(packedPaths.has("dist/index.d.ts")).toBe(true);
  });

  it("typechecks in a completely isolated external consumer under both NodeNext and Bundler moduleResolution", () => {
    const consumerRoot = mkdtempSync(path.join(tmpdir(), "openma-core-consumer-"));
    tempDirs.push(consumerRoot);

    const installedCore = path.join(consumerRoot, "node_modules", "@openma", "core");
    mkdirSync(installedCore, { recursive: true });
    cpSync(distDir, path.join(installedCore, "dist"), { recursive: true });
    cpSync(path.join(packageRoot, "package.json"), path.join(installedCore, "package.json"));

    writeFileSync(
      path.join(consumerRoot, "consumer.ts"),
      `import {
  admitAllSessionCreates,
  admitAllSessionWork,
  CustomInvocationConflict,
  SessionBudgetReachedError,
  type Agent,
  type AgentStore,
  type ManagedAgentsApplicationPorts,
  type ManagedPlatformStores,
  type Session,
  type SessionCreateAdmissionPort,
  type SessionStore,
  type VirtualUnitPricingCatalog,
  type WorkspaceQuotaPolicy,
  type WorkspaceUsageSourcePort,
} from "@openma/core";

export const hook: SessionCreateAdmissionPort = {
  async admit(input) {
    if (input.workspaceId === "blocked") {
      return {
        type: "admission_denied",
        status: 403,
        code: "blocked",
        message: "Blocked",
        body: { type: "error" },
      };
    }
    return admitAllSessionCreates.admit(input);
  },
};

export const usageSource: WorkspaceUsageSourcePort = {
  async readWorkspaceUsage() {
    return { modelListCostPico: 0n, virtualUnits: { sandbox_active_seconds: 10n } };
  },
};

export const pricing: VirtualUnitPricingCatalog = {
  version: 1,
  currency: "USD",
  units: { sandbox_active_seconds: { usd_per_units: "0.003", unit_quantity: 60 } },
};

export const quota: WorkspaceQuotaPolicy = {
  window: { type: "total" },
  defaultLimits: { maxTotalSpendUsd: "10.00" },
};

export type VerifyTypes = [
  Agent,
  Session,
  AgentStore,
  SessionStore,
  ManagedPlatformStores,
  ManagedAgentsApplicationPorts,
];

export const defaults = [
  admitAllSessionCreates,
  admitAllSessionWork,
  new CustomInvocationConflict(),
  new SessionBudgetReachedError(),
];
`,
      "utf8",
    );

    const tscBin = path.join(
      repoRoot,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "tsc.cmd" : "tsc",
    );

    for (const [label, moduleSetting, resolution] of [
      ["nodenext", "NodeNext", "NodeNext"],
      ["bundler", "ESNext", "Bundler"],
    ] as const) {
      const tsconfigPath = path.join(consumerRoot, `tsconfig.${label}.json`);
      writeFileSync(
        tsconfigPath,
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              module: moduleSetting,
              moduleResolution: resolution,
              lib: ["ES2022"],
              types: [],
              strict: true,
              skipLibCheck: false,
              noEmit: true,
            },
            include: ["consumer.ts"],
          },
          null,
          2,
        ),
      );
      execFileSync(tscBin, ["-p", tsconfigPath], { cwd: consumerRoot, stdio: "pipe" });
    }
  });
});
