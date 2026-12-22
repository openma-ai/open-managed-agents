#!/usr/bin/env node
/**
 * Sandbox provider harness primitive completeness gate
 * (CONTRIBUTING.md "Harness primitive completeness (mandatory merge gate)").
 *
 * Every provider registered in `apps/main-node/src/sandbox-provider.ts`
 * (`SANDBOX_PROVIDER_PATHS`) must implement the pure Sandbox SDK v2 harness
 * primitive surface with zero exceptions:
 *   - v2Adapter        (Sandbox SDK v2 `./v2` SandboxAdapterPort wired in main-node)
 *   - duplexProcess    (SandboxDuplexProcessPort: spawnDuplexProcess for ACP)
 *   - managedProcess   (SandboxManagedProcessPort: startManagedProcess for Work;
 *                       can delegate in one line to `startManagedProcessViaDuplex`
 *                       from `@open-managed-agents/sandbox-port-kit`)
 *   - conformance      (registered in packages/managed-runtime-host/src/provider-conformance.ts)
 *   - liveTest         (opt-in live/certification test against the real service)
 *
 * Legacy v1 `sandboxFactory` and `sandboxProvider` exports are retired and
 * forbidden: Node composes every provider directly via `sessionSandboxAdapter`.
 * Platform capabilities a vendor genuinely lacks (pause, checkpoint,
 * environment snapshots, native egress/storage) degrade explicitly inside the
 * v2 contract (`{ kind: "self" }`, omitting optional `snapshotEnvironment`,
 * port-kit fallbacks).
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const REQUIRED_PRIMITIVES = [
  "v2Adapter",
  "duplexProcess",
  "managedProcess",
  "conformance",
  "liveTest",
];

/** Parses `export const SANDBOX_PROVIDER_PATHS = { ... } as const;` into
 *  `Array<{ provider, modulePath }>`. */
export function parseSandboxProviderPaths(source) {
  const blockMatch = /export\s+const\s+SANDBOX_PROVIDER_PATHS\s*=\s*\{([\s\S]*?)\}\s*as\s+const/u.exec(source);
  if (!blockMatch) {
    throw new Error("Could not locate SANDBOX_PROVIDER_PATHS in apps/main-node/src/sandbox-provider.ts");
  }
  const entries = [];
  const linePattern = /(?:["']([^"']+)["']|([A-Za-z0-9_-]+))\s*:\s*["']([^"']+)["']/gu;
  for (const match of blockMatch[1].matchAll(linePattern)) {
    const provider = match[1] ?? match[2];
    const modulePath = match[3];
    if (provider && modulePath) entries.push({ provider, modulePath });
  }
  return entries;
}

/** Parses `ManagedRuntimeProviderId` union members from `provider-conformance.ts`. */
export function parseConformanceProviderIds(source) {
  const match = /export\s+type\s+ManagedRuntimeProviderId\s*=([\s\S]*?);/u.exec(source);
  if (!match) return new Set();
  const ids = new Set();
  for (const item of match[1].matchAll(/["']([^"']+)["']/gu)) {
    ids.add(item[1]);
  }
  return ids;
}

function readAllFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...readAllFiles(full));
    else if ([".ts", ".mts", ".tsx", ".mjs", ".js"].includes(extname(entry.name))) {
      out.push({ path: full, name: entry.name, content: readFileSync(full, "utf8") });
    }
  }
  return out;
}

function packageDirByName(root) {
  const map = new Map();
  const packagesDir = join(root, "packages");
  if (!existsSync(packagesDir)) return map;
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(packagesDir, entry.name);
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (typeof pkg.name === "string") map.set(pkg.name, { dir, pkg });
    } catch {
      // Ignore malformed fixture manifests.
    }
  }
  return map;
}

/**
 * Inspects one provider package and returns which required primitives (and
 * forbidden legacy v1 exports) it exposes.
 */
export function inspectProviderPrimitives({
  provider,
  packageInfo,
  componentsSource,
  conformanceIds,
}) {
  const { dir, pkg } = packageInfo;
  const srcFiles = readAllFiles(join(dir, "src"));
  const testFiles = readAllFiles(join(dir, "test"));
  const combinedSrc = srcFiles.map((f) => f.content).join("\n");

  const hasSandboxFactory =
    /\bexport\s+(?:const|function|async\s+function)\s+sandboxFactory\b/u.test(combinedSrc)
    || /\bexport\s*\{[^}]*\bsandboxFactory\b/u.test(combinedSrc);

  const hasSandboxProvider =
    /\bexport\s+(?:const|function|async\s+function)\s+sandboxProvider\b/u.test(combinedSrc)
    || /\bexport\s*\{[^}]*\bsandboxProvider\b/u.test(combinedSrc);

  const hasDuplexProcess = /\bspawnDuplexProcess\s*(?:\(|:)/u.test(combinedSrc);

  const hasManagedProcess = /\bstartManagedProcess\s*(?:\(|:)/u.test(combinedSrc);

  const hasV2Export = Boolean(pkg.exports && typeof pkg.exports === "object" && "./v2" in pkg.exports);
  const hasV2AdapterImpl =
    hasV2Export
    && /\bSandboxAdapterPort\b/u.test(combinedSrc)
    && new RegExp(`selection\\.provider\\s*===\\s*["']${provider.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}["']`, "u").test(componentsSource);

  const hasConformance = conformanceIds.has(provider);

  const scripts = pkg.scripts ?? {};
  const hasLiveScript = Object.keys(scripts).some((name) => /^test:(?:live|certification)/u.test(name));
  const hasLiveTestFile = testFiles.some((f) => /(?:\.live|certification\.e2e)\.test\.[cm]?ts$/u.test(f.name));
  const hasLiveTest = hasLiveScript || hasLiveTestFile;

  return {
    v2Adapter: hasV2AdapterImpl,
    duplexProcess: hasDuplexProcess,
    managedProcess: hasManagedProcess,
    conformance: hasConformance,
    liveTest: hasLiveTest,
    sandboxFactory: hasSandboxFactory,
    sandboxProvider: hasSandboxProvider,
  };
}

/** Pure verdict evaluator for easy unit testing. */
export function evaluateProviderPrimitives({
  providers,
  observedByProvider,
}) {
  const violations = [];

  for (const provider of providers) {
    const observed = observedByProvider[provider];
    for (const primitive of REQUIRED_PRIMITIVES) {
      if (!observed?.[primitive]) {
        violations.push(
          `${provider}: missing required harness primitive "${primitive}" (see CONTRIBUTING.md "Harness primitive completeness")`,
        );
      }
    }
    if (observed?.sandboxFactory) {
      violations.push(
        `${provider}: exports retired legacy v1 "sandboxFactory" — remove it and use Sandbox SDK v2 (./v2 SandboxAdapterPort) only`,
      );
    }
    if (observed?.sandboxProvider) {
      violations.push(
        `${provider}: exports retired legacy v1 "sandboxProvider" — remove it and use Sandbox SDK v2 (./v2 SandboxAdapterPort) only`,
      );
    }
  }

  return violations.sort();
}

export function sandboxProviderPrimitiveViolations(root = process.cwd()) {
  const providerFile = join(root, "apps", "main-node", "src", "sandbox-provider.ts");
  const componentsFile = join(root, "apps", "main-node", "src", "components.ts");
  const conformanceFile = join(root, "packages", "managed-runtime-host", "src", "provider-conformance.ts");

  const entries = parseSandboxProviderPaths(readFileSync(providerFile, "utf8"));
  const componentsSource = readFileSync(componentsFile, "utf8");
  const conformanceIds = parseConformanceProviderIds(readFileSync(conformanceFile, "utf8"));
  const packages = packageDirByName(root);

  // Deduplicate alias names (e.g. `boxlite` -> `sandbox-adapter-litebox`) by target module.
  const seenModules = new Set();
  const canonicalProviders = [];
  const observedByProvider = {};
  const violations = [];

  for (const { provider, modulePath } of entries) {
    if (seenModules.has(modulePath)) continue;
    seenModules.add(modulePath);
    const packageInfo = packages.get(modulePath);
    if (!packageInfo) {
      violations.push(`${provider}: target workspace package ${modulePath} not found under packages/`);
      continue;
    }
    canonicalProviders.push(provider);
    observedByProvider[provider] = inspectProviderPrimitives({
      provider,
      packageInfo,
      componentsSource,
      conformanceIds,
    });
  }

  violations.push(
    ...evaluateProviderPrimitives({
      providers: canonicalProviders,
      observedByProvider,
    }),
  );

  return { canonicalProviders, observedByProvider, violations: violations.sort() };
}

function main() {
  const { canonicalProviders, violations } = sandboxProviderPrimitiveViolations(process.cwd());
  if (violations.length > 0) {
    throw new Error(
      `Sandbox provider harness primitive gate failed:\n${violations.map((v) => `  - ${v}`).join("\n")}`,
    );
  }
  console.log(
    `Sandbox provider primitive gate passed: ${canonicalProviders.length} pure-v2 providers checked (${canonicalProviders.join(", ")}).`,
  );
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (entry && import.meta.url === entry) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
