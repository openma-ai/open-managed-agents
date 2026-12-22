#!/usr/bin/env node
/**
 * Builds self-contained `@openma/server` artifacts under `dist/`:
 *   - `dist/runtime/index.js` + lazy ESM chunks: bundles all private
 *     `@open-managed-agents/*` internals while keeping `@openma/core` and all
 *     declared external npm dependencies external.
 *   - `dist/index.js`: thin ESM entrypoint re-exporting `./runtime/index.js`.
 *   - `dist/migrations/` & `dist/migrations-sqlite/`: Drizzle SQL migrations
 *     resolved relative to `dist/runtime/*.js` (`../migrations*`).
 *   - `dist/index.d.ts` + `dist/types.d.ts`: self-contained TypeScript
 *     declarations referencing only `@openma/core`, `hono`, and standard
 *     ES/DOM/Node types — zero `@open-managed-agents/*` specifiers.
 */

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageRoot, "..", "..");
const distDir = path.join(packageRoot, "dist");
const runtimeOutDir = path.join(distDir, "runtime");
const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));

const ALLOWED_EXTERNAL_PACKAGES = new Set([
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.optionalDependencies ?? {}),
  ...Object.keys(manifest.peerDependencies ?? {}),
]);

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((mod) => `node:${mod}`),
]);

// Redirect pure contract runtime values to `@openma/core` so Error subclasses
// (`CustomInvocationConflict`) share one runtime identity across `@openma/core`
// and `@openma/server` without duplicate exports.
const PORTS_SRC_DIR = path.join(repoRoot, "packages", "managed-agents-ports", "src");
const CORE_REDIRECT_SPECIFIERS = new Set([
  "@open-managed-agents/managed-agents-ports/custom-tool-invocations",
  "@open-managed-agents/managed-agents-ports/sessions/admission",
  "@open-managed-agents/managed-agents-ports/sessions/work-admission",
  "@open-managed-agents/managed-agents-ports/session-execution/projection-persistence",
]);
const CORE_REDIRECT_FILES = new Set([
  path.join(PORTS_SRC_DIR, "custom-tool-invocations.ts"),
  path.join(PORTS_SRC_DIR, "sessions", "admission.ts"),
  path.join(PORTS_SRC_DIR, "sessions", "work-admission.ts"),
  path.join(PORTS_SRC_DIR, "session-execution", "projection-persistence.ts"),
]);

function importedPackageName(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

async function buildBundle() {
  const undeclaredExternals = new Set();

  await build({
    entryPoints: { index: path.join(packageRoot, "src", "index.ts") },
    outdir: runtimeOutDir,
    bundle: true,
    splitting: true,
    platform: "node",
    format: "esm",
    target: "node20",
    treeShaking: true,
    keepNames: true,
    legalComments: "none",
    logLevel: "warning",
    plugins: [
      {
        name: "externalize-public-deps-only",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^\./ }, (args) => {
            if (!args.resolveDir) return null;
            const base = path.resolve(args.resolveDir, args.path);
            for (const candidate of [base, `${base}.ts`, base.replace(/\.js$/u, ".ts")]) {
              if (CORE_REDIRECT_FILES.has(candidate)) {
                return { path: "@openma/core", external: true };
              }
            }
            return null;
          });
          pluginBuild.onResolve({ filter: /^[^./]/ }, (args) => {
            if (CORE_REDIRECT_SPECIFIERS.has(args.path)) {
              return { path: "@openma/core", external: true };
            }
            if (args.path.startsWith("@open-managed-agents/")) {
              return null;
            }
            if (args.path.startsWith("node:") || NODE_BUILTINS.has(args.path)) {
              return { path: args.path, external: true };
            }
            const pkgName = importedPackageName(args.path);
            if (!ALLOWED_EXTERNAL_PACKAGES.has(pkgName)) {
              undeclaredExternals.add(`${pkgName} (via "${args.path}" from ${path.relative(repoRoot, args.importer)})`);
            }
            return { path: args.path, external: true };
          });
        },
      },
    ],
  });

  if (undeclaredExternals.size > 0) {
    throw new Error(
      `@openma/server imports undeclared external package(s); declare them in dependencies/peerDependencies:\n${[...undeclaredExternals].sort().map((e) => `  - ${e}`).join("\n")}`,
    );
  }

  writeFileSync(
    path.join(distDir, "index.js"),
    'export * from "./runtime/index.js";\n',
    "utf8",
  );
}

function copyMigrations() {
  for (const folder of ["migrations", "migrations-sqlite"]) {
    const src = path.join(repoRoot, "apps", "main-node", folder);
    if (!existsSync(src)) {
      throw new Error(`Missing required migration directory: ${src}`);
    }
    const dest = path.join(distDir, folder);
    mkdirSync(path.join(dest, "meta"), { recursive: true });
    // Drizzle runtime migrators read only `*.sql` and `meta/_journal.json`;
    // skipping design-time `meta/*_snapshot.json` saves ~16 MB in the npm pack.
    cpSync(path.join(src, "meta", "_journal.json"), path.join(dest, "meta", "_journal.json"));
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".sql")) {
        cpSync(path.join(src, entry.name), path.join(dest, entry.name));
      }
    }
  }
}

function buildDeclarations() {
  const stageRoot = mkdtempSync(path.join(tmpdir(), "openma-server-dts-"));
  const stageOut = path.join(stageRoot, "out");
  mkdirSync(stageOut, { recursive: true });

  try {
    const coreTypesPath = path.join(repoRoot, "packages", "core", "dist", "index.d.ts");
    const coreEntry = existsSync(coreTypesPath)
      ? coreTypesPath
      : path.join(repoRoot, "packages", "core", "src", "index.ts");

    const tsconfigPath = path.join(stageRoot, "tsconfig.json");
    writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            lib: ["ES2023"],
            types: ["node", "@cloudflare/workers-types"],
            typeRoots: [
              path.join(packageRoot, "node_modules", "@types"),
              path.join(repoRoot, "node_modules", "@types"),
              path.join(repoRoot, "node_modules"),
            ],
            strict: true,
            skipLibCheck: true,
            declaration: true,
            declarationMap: false,
            emitDeclarationOnly: true,
            rootDir: path.join(packageRoot, "src"),
            outDir: stageOut,
            paths: {
              "@openma/core": [coreEntry],
            },
          },
          include: [
            path.join(packageRoot, "src", "index.ts"),
            path.join(packageRoot, "src", "types.ts"),
          ],
        },
        null,
        2,
      ),
    );

    const tscBin = path.join(
      repoRoot,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "tsc.cmd" : "tsc",
    );
    execFileSync(tscBin, ["-p", tsconfigPath], {
      cwd: packageRoot,
      stdio: "inherit",
    });

    for (const dtsFile of ["index.d.ts", "types.d.ts"]) {
      const emitted = path.join(stageOut, dtsFile);
      if (!existsSync(emitted)) {
        throw new Error(`Expected emitted declaration file is missing: ${dtsFile}`);
      }
      cpSync(emitted, path.join(distDir, dtsFile));
    }
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else out.push(full);
  }
  return out;
}

function verifyDist() {
  const files = collectFiles(distDir);
  const violations = [];

  for (const file of files) {
    const rel = path.relative(packageRoot, file);
    if (file.endsWith(".d.ts")) {
      const content = readFileSync(file, "utf8");
      if (content.includes("@open-managed-agents/")) {
        violations.push(`${rel}: leaked @open-managed-agents/ reference in declaration file`);
      }
      if (content.includes("./runtime")) {
        violations.push(`${rel}: leaked internal ./runtime import in declaration file`);
      }
      for (const match of content.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/gu)) {
        const specifier = match[1];
        if (specifier.startsWith(".") || specifier.startsWith("node:")) continue;
        const pkgName = importedPackageName(specifier);
        if (!ALLOWED_EXTERNAL_PACKAGES.has(pkgName)) {
          violations.push(`${rel}: undeclared external type import "${specifier}"`);
        }
      }
    } else if (file.endsWith(".js")) {
      const content = readFileSync(file, "utf8");
      for (const match of content.matchAll(/\b(?:from|import\s*\()\s*["'](@open-managed-agents\/[^"']+)["']/gu)) {
        violations.push(`${rel}: leaked @open-managed-agents/ import "${match[1]}"`);
      }
    }
  }

  for (const required of ["index.js", "index.d.ts", "types.d.ts", "migrations", "migrations-sqlite"]) {
    if (!existsSync(path.join(distDir, required))) {
      violations.push(`dist/${required}: missing required build artifact`);
    }
  }

  if (violations.length > 0) {
    throw new Error(`@openma/server dist verification failed:\n${violations.map((v) => `  - ${v}`).join("\n")}`);
  }
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });
await buildBundle();
copyMigrations();
buildDeclarations();
verifyDist();
console.log(`Built @openma/server (${collectFiles(distDir).length} files in dist/).`);
