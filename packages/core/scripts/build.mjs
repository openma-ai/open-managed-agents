#!/usr/bin/env node
/**
 * Builds self-contained `@openma/core` artifacts under `dist/`:
 *   - `dist/index.js` (+ sourcemap): tiny ESM bundle containing only the pure
 *     default admit-all hooks and contract error/result helpers (zero external
 *     runtime imports, zero `@open-managed-agents/*` specifiers).
 *   - `dist/index.d.ts` + `dist/_types/**\/*.d.ts`: self-contained TypeScript
 *     declarations emitted by `tsc --emitDeclarationOnly` from the transitively
 *     reachable pure workspace contract files, with every relative import using
 *     an explicit `.js` extension (compatible with Node16, NodeNext, and
 *     Bundler module resolution) and zero `@open-managed-agents/*` specifiers.
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageRoot, "..", "..");
const distDir = path.join(packageRoot, "dist");
const srcEntry = path.join(packageRoot, "src", "index.ts");

function loadWorkspacePackages() {
  const packages = new Map();
  const packagesDir = path.join(repoRoot, "packages");
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(packagesDir, entry.name);
    const manifestPath = path.join(dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (typeof manifest.name === "string") {
      packages.set(manifest.name, {
        name: manifest.name,
        slug: entry.name,
        dir,
        manifest,
      });
    }
  }
  return packages;
}

function resolveTsFile(basePath) {
  const normalized = basePath.endsWith(".js")
    ? basePath.slice(0, -3)
    : basePath.endsWith(".mjs")
      ? basePath.slice(0, -4)
      : basePath;
  for (const candidate of [
    normalized,
    `${normalized}.ts`,
    `${normalized}.mts`,
    path.join(normalized, "index.ts"),
    path.join(normalized, "index.mts"),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(`Cannot resolve TypeScript module: ${basePath}`);
}

function resolveWorkspaceSpecifier(specifier, workspacePackages) {
  let matchedPkg = null;
  let subpath = ".";
  for (const [name, info] of workspacePackages) {
    if (specifier === name) {
      matchedPkg = info;
      subpath = ".";
      break;
    }
    if (specifier.startsWith(`${name}/`)) {
      matchedPkg = info;
      subpath = `./${specifier.slice(name.length + 1)}`;
      break;
    }
  }
  if (!matchedPkg) {
    throw new Error(`Unknown workspace package specifier in @openma/core: ${specifier}`);
  }

  const exportsField = matchedPkg.manifest.exports;
  let targetRel = null;
  if (typeof exportsField === "string") {
    if (subpath === ".") targetRel = exportsField;
  } else if (exportsField && typeof exportsField === "object") {
    if (subpath in exportsField) {
      targetRel = exportsField[subpath];
    } else {
      for (const [pattern, target] of Object.entries(exportsField)) {
        const starIndex = pattern.indexOf("*");
        if (starIndex === -1) continue;
        const prefix = pattern.slice(0, starIndex);
        const suffix = pattern.slice(starIndex + 1);
        if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
          const wildcard = subpath.slice(prefix.length, subpath.length - suffix.length);
          const resolvedTarget = typeof target === "string"
            ? target
            : target?.types ?? target?.import ?? target?.default;
          if (typeof resolvedTarget === "string") {
            targetRel = resolvedTarget.replace("*", wildcard);
            break;
          }
        }
      }
    }
  }

  if (targetRel && typeof targetRel === "object") {
    targetRel = targetRel.types ?? targetRel.import ?? targetRel.default ?? null;
  }
  if (typeof targetRel !== "string") {
    targetRel = subpath === "." ? "./src/index.ts" : `./src/${subpath.slice(2)}.ts`;
  }
  return resolveTsFile(path.resolve(matchedPkg.dir, targetRel));
}

function toPosix(filePath) {
  return filePath.split(path.sep).join("/");
}

/**
 * Rewrite all import/export specifiers in a TypeScript file while skipping
 * comments and string literals outside import/export/import() clauses.
 */
function rewriteSpecifiers(source, onSpecifier) {
  const tokenPattern =
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|(\b(?:import|export)\b(?:\s+type)?(?:\s*(?:\*|\{[\s\S]*?\}|[\w$]+(?:\s*,\s*(?:\*|\{[\s\S]*?\}))?)\s*(?:as\s+[\w$]+\s*)?)?\s*\bfrom\s*)(["'])([^"']+)\2|(\bimport\s*\(\s*)(["'])([^"']+)\5(\s*\))/gu;

  return source.replace(
    tokenPattern,
    (match, fromPrefix, fromQuote, fromSpec, dynPrefix, dynQuote, dynSpec, dynSuffix) => {
      if (fromSpec !== undefined) {
        const next = onSpecifier(fromSpec);
        return `${fromPrefix}${fromQuote}${next}${fromQuote}`;
      }
      if (dynSpec !== undefined) {
        const next = onSpecifier(dynSpec);
        return `${dynPrefix}${dynQuote}${next}${dynQuote}${dynSuffix}`;
      }
      return match;
    },
  );
}

function stagedRelativePath(absFile, workspacePackages) {
  const relFromCoreSrc = path.relative(path.join(packageRoot, "src"), absFile);
  if (!relFromCoreSrc.startsWith("..") && !path.isAbsolute(relFromCoreSrc)) {
    return toPosix(relFromCoreSrc);
  }
  for (const info of workspacePackages.values()) {
    const relFromPkgSrc = path.relative(path.join(info.dir, "src"), absFile);
    if (!relFromPkgSrc.startsWith("..") && !path.isAbsolute(relFromPkgSrc)) {
      return toPosix(path.posix.join("_types", info.slug, toPosix(relFromPkgSrc)));
    }
  }
  throw new Error(`Source file outside packages/*/src cannot be staged into @openma/core: ${absFile}`);
}

function relativeImportWithJsExt(fromStagedRel, toStagedRel) {
  let rel = path.posix.relative(path.posix.dirname(fromStagedRel), toStagedRel);
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel.replace(/\.mts$/u, ".mjs").replace(/\.ts$/u, ".js");
}

/**
 * Strip non-public Cloudflare-specific binding ports (`SessionUsageMeterPort`,
 * `SessionCreateRateLimiterPort`, `SessionCreateDailyCounterPort`) from the
 * staged admission contract so they never appear in shipped `@openma/core`
 * `.d.ts` files.
 */
function sanitizeStagedSource(absFile, source) {
  let sanitized = source;
  if (toPosix(absFile).endsWith("packages/managed-agents-ports/src/sessions/admission.ts")) {
    sanitized = sanitized
      .replace(/\/\*\* Short-window rate limiter adapter[\s\S]*?export interface SessionCreateRateLimiterPort \{[\s\S]*?\n\}\n*/u, "")
      .replace(/\/\*\* Daily create counter adapter[\s\S]*?export interface SessionCreateDailyCounterPort \{[\s\S]*?\n\}\n*/u, "")
      .replace(/\/\*\* Usage\/billing meter adapter[\s\S]*?export interface SessionUsageMeterPort \{[\s\S]*?\n\}\n*/u, "");
  }
  // Rewrite internal monorepo `@deprecated Import ... from @open-managed-agents/...`
  // comments so published `.d.ts` files never mention private workspace scopes.
  sanitized = sanitized.replaceAll(
    /(\/\*\*[^*]*(?:\*(?!\/)[^*]*)*)@open-managed-agents\/[a-z0-9-]+(?:\/[a-z0-9/_-]+)?/gu,
    "$1@openma/core",
  );
  return sanitized;
}

async function buildBundle(workspacePackages) {
  await build({
    entryPoints: [srcEntry],
    outfile: path.join(distDir, "index.js"),
    bundle: true,
    format: "esm",
    target: "es2022",
    treeShaking: true,
    legalComments: "none",
    plugins: [
      {
        name: "enforce-zero-external-deps",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^[^./]/ }, (args) => {
            if (args.path.startsWith("@open-managed-agents/")) {
              return { path: resolveWorkspaceSpecifier(args.path, workspacePackages) };
            }
            return {
              errors: [
                {
                  text: `@openma/core must have zero external runtime dependencies (found "${args.path}" imported from "${args.importer}")`,
                },
              ],
            };
          });
        },
      },
    ],
  });
}

function buildDeclarations(workspacePackages) {
  const stageRoot = mkdtempSync(path.join(tmpdir(), "openma-core-dts-"));
  const stageSrcDir = path.join(stageRoot, "src");
  mkdirSync(stageSrcDir, { recursive: true });

  try {
    const visited = new Set();
    const queue = [srcEntry];

    while (queue.length > 0) {
      const currentAbs = queue.pop();
      if (visited.has(currentAbs)) continue;
      visited.add(currentAbs);

      const currentStagedRel = stagedRelativePath(currentAbs, workspacePackages);
      const rawSource = sanitizeStagedSource(currentAbs, readFileSync(currentAbs, "utf8"));
      const rewritten = rewriteSpecifiers(rawSource, (specifier) => {
        let targetAbs;
        if (specifier.startsWith(".")) {
          targetAbs = resolveTsFile(path.resolve(path.dirname(currentAbs), specifier));
        } else if (specifier.startsWith("@open-managed-agents/")) {
          targetAbs = resolveWorkspaceSpecifier(specifier, workspacePackages);
        } else {
          throw new Error(
            `@openma/core declarations must have zero external package dependencies (found "${specifier}" in ${currentAbs})`,
          );
        }
        if (!visited.has(targetAbs)) queue.push(targetAbs);
        const targetStagedRel = stagedRelativePath(targetAbs, workspacePackages);
        return relativeImportWithJsExt(currentStagedRel, targetStagedRel);
      });

      const destPath = path.join(stageSrcDir, currentStagedRel);
      mkdirSync(path.dirname(destPath), { recursive: true });
      writeFileSync(destPath, rewritten, "utf8");
    }

    const tsconfigPath = path.join(stageRoot, "tsconfig.json");
    writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            lib: ["ES2022", "DOM"],
            types: [],
            strict: true,
            skipLibCheck: false,
            declaration: true,
            declarationMap: false,
            emitDeclarationOnly: true,
            rootDir: stageSrcDir,
            outDir: distDir,
          },
          include: ["src/**/*.ts"],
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
      cwd: stageRoot,
      stdio: "inherit",
    });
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
    if (!file.endsWith(".js") && !file.endsWith(".d.ts")) continue;
    const content = readFileSync(file, "utf8");
    if (content.includes("@open-managed-agents/")) {
      violations.push(`${path.relative(packageRoot, file)}: leaked @open-managed-agents/ specifier`);
    }
    for (const match of content.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/gu)) {
      const specifier = match[1];
      if (!specifier.startsWith(".")) {
        violations.push(`${path.relative(packageRoot, file)}: external import "${specifier}"`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`@openma/core dist verification failed:\n${violations.map((v) => `  - ${v}`).join("\n")}`);
  }
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });
const workspacePackages = loadWorkspacePackages();
await buildBundle(workspacePackages);
buildDeclarations(workspacePackages);
verifyDist();
console.log(`Built @openma/core (${collectFiles(distDir).length} files in dist/).`);
