import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageRoot, "..", "..");
const coreRoot = path.join(repoRoot, "packages", "core");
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

describe("@openma/server package boundary, packed artifact, and isolated consumer types", () => {
  it("declares public OIDC metadata, clean external deps, and zero private @open-managed-agents/* deps", () => {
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

    expect(manifest.name).toBe("@openma/server");
    expect(manifest.private).not.toBe(true);
    expect(manifest.publishConfig?.access).toBe("public");
    expect(manifest.repository?.url).toBe("https://github.com/openma-ai/open-managed-agents");
    expect(manifest.repository?.directory).toBe("packages/server");
    expect(manifest.files).toContain("dist");

    expect(manifest.dependencies?.hono).toBeTruthy();
    expect(manifest.dependencies?.zod).toBeTruthy();
    expect(manifest.peerDependencies?.["@openma/core"]).toMatch(/^\^?0\./);

    for (const section of ["dependencies", "peerDependencies", "optionalDependencies"] as const) {
      const deps = manifest[section] ?? {};
      for (const [dep, spec] of Object.entries(deps)) {
        expect(dep.startsWith("@open-managed-agents/"), `${section}.${dep}`).toBe(false);
        expect(spec.startsWith("workspace:"), `${section}.${dep}=${spec}`).toBe(false);
      }
    }
  });

  it("bundles private internals cleanly with zero @open-managed-agents/* specifiers in dist JS and .d.ts", () => {
    expect(existsSync(path.join(distDir, "index.js"))).toBe(true);
    expect(existsSync(path.join(distDir, "index.d.ts"))).toBe(true);
    expect(existsSync(path.join(distDir, "types.d.ts"))).toBe(true);
    expect(existsSync(path.join(distDir, "migrations", "meta", "_journal.json"))).toBe(true);
    expect(existsSync(path.join(distDir, "migrations-sqlite", "meta", "_journal.json"))).toBe(true);

    const files = collectFiles(distDir);
    for (const file of files) {
      const rel = path.relative(packageRoot, file);
      if (file.endsWith(".d.ts")) {
        const content = readFileSync(file, "utf8");
        expect(content, `${rel} leaked @open-managed-agents/`).not.toContain(
          "@open-managed-agents/",
        );
        expect(content, `${rel} leaked internal ./runtime`).not.toContain("./runtime");
        expect(content, `${rel} leaked Cloudflare types`).not.toMatch(
          /\b(?:D1Database|R2Bucket|DurableObjectNamespace|@cloudflare\/workers-types)\b/u,
        );
        expect(content, `${rel} contains wallet/billing code`).not.toMatch(
          /\b(?:wallet|stripe|credit_ledger|chargeCustomer|cf-billing)\b/iu,
        );
      } else if (file.endsWith(".js")) {
        const content = readFileSync(file, "utf8");
        expect(content, `${rel} leaked @open-managed-agents/ import`).not.toMatch(
          /\b(?:from|import\s*\()\s*["']@open-managed-agents\//u,
        );
      }
    }
  });

  it("packs cleanly via npm pack --dry-run --json with entrypoints and migration assets", () => {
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

    expect(parsed[0]!.name).toBe("@openma/server");
    expect(packedPaths.has("package.json")).toBe(true);
    expect(packedPaths.has("README.md")).toBe(true);
    expect(packedPaths.has("dist/index.js")).toBe(true);
    expect(packedPaths.has("dist/index.d.ts")).toBe(true);
    expect(packedPaths.has("dist/types.d.ts")).toBe(true);
    expect(packedPaths.has("dist/runtime/index.js")).toBe(true);
    expect(packedPaths.has("dist/migrations/meta/_journal.json")).toBe(true);
    expect(packedPaths.has("dist/migrations-sqlite/meta/_journal.json")).toBe(true);
  });

  it("typechecks in a completely isolated external consumer with only @openma/core, @openma/server, and hono", () => {
    const consumerRoot = mkdtempSync(path.join(tmpdir(), "openma-server-consumer-"));
    tempDirs.push(consumerRoot);

    const installedCore = path.join(consumerRoot, "node_modules", "@openma", "core");
    const installedServer = path.join(consumerRoot, "node_modules", "@openma", "server");
    mkdirSync(installedCore, { recursive: true });
    mkdirSync(installedServer, { recursive: true });

    cpSync(path.join(coreRoot, "dist"), path.join(installedCore, "dist"), { recursive: true });
    cpSync(path.join(coreRoot, "package.json"), path.join(installedCore, "package.json"));
    cpSync(distDir, path.join(installedServer, "dist"), { recursive: true });
    cpSync(path.join(packageRoot, "package.json"), path.join(installedServer, "package.json"));

    // Only link hono (a declared dependency of @openma/server); zero @open-managed-agents/* or CF types.
    const honoReal = path.join(packageRoot, "node_modules", "hono");
    symlinkSync(honoReal, path.join(consumerRoot, "node_modules", "hono"), "dir");

    writeFileSync(
      path.join(consumerRoot, "consumer.ts"),
      `import {
  admitAllSessionCreates,
  type AgentStore,
  type SessionCreateAdmissionPort,
  type WorkspaceUsageSourcePort,
} from "@openma/core";
import {
  composeSessionCreateAdmissions,
  createApp,
  createNodeControlPlane,
  createPortToken,
  defineAppModule,
  loadNodeConfig,
  MemoryWorkspaceUsageSource,
  nodeDefaults,
  providePort,
  serveNodeControlPlane,
  SqlWorkspaceUsageSource,
  WorkspaceQuotaAdmission,
  type NodeComponentOverrides,
  type NodeComponents,
  type NodeConfig,
} from "@openma/server";

export async function assemble(
  env: Record<string, string | undefined>,
  customAgentStore?: AgentStore,
  customUsage?: WorkspaceUsageSourcePort,
) {
  const config: NodeConfig = loadNodeConfig(env);
  const usageSource = customUsage ?? new MemoryWorkspaceUsageSource();
  const quotaHook = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
    policy: { window: { type: "total" }, defaultLimits: { maxTotalSpendUsd: "5.00" } },
    usageSource,
    clock: { now: () => new Date() },
  });
  const policyHook: SessionCreateAdmissionPort = {
    admit: async () => ({ type: "admitted" }),
  };
  const composed = composeSessionCreateAdmissions(quotaHook, policyHook);

  const overrides: NodeComponentOverrides = {
    sessionCreateAdmission: composed,
    workspaceUsageSource: usageSource,
    ...(customAgentStore ? { stores: { agents: customAgentStore } } : {}),
  };
  const components: NodeComponents = await nodeDefaults(config, overrides);
  const sqlUsage = new SqlWorkspaceUsageSource(components.database.sql);
  void sqlUsage;

  const cp = await createNodeControlPlane(components);
  const token = createPortToken<string>("example.tag");
  const app = createApp({
    modules: [
      providePort(token, "ok"),
      defineAppModule({ name: "noop", provides: [], requires: [token], setup: () => ({ ports: [] }) }),
    ],
  });
  return { cp, app, serveNodeControlPlane };
}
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
              lib: ["ES2022", "DOM"],
              types: [],
              strict: true,
              skipLibCheck: true,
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
