#!/usr/bin/env node
/**
 * Sandbox provider harness primitive completeness gate
 * (CONTRIBUTING.md "Harness primitive completeness (mandatory merge gate)").
 *
 * Every provider registered in `apps/main-node/src/sandbox-provider.ts`
 * (`SANDBOX_PROVIDER_PATHS`) must implement the complete OpenMA harness
 * primitive surface:
 *   - sandboxFactory   (with `allocationIsolation: true`)
 *   - sandboxProvider  (SandboxProviderPort: create/resume/restore)
 *   - duplexProcess    (SandboxDuplexProcessPort: spawnDuplexProcess for ACP)
 *   - managedProcess   (SandboxManagedProcessPort: startManagedProcess for Work)
 *   - v2Adapter        (Sandbox SDK v2 `./v2` SandboxAdapterPort wired in main-node)
 *   - conformance      (registered in packages/managed-runtime-host/src/provider-conformance.ts)
 *   - liveTest         (opt-in live/certification test against the real service)
 *
 * Pre-existing legacy providers with known gaps are recorded in
 * `LEGACY_PRIMITIVE_GAPS` as a strictly shrinking ratchet:
 *   - New providers get ZERO exceptions.
 *   - Stale entries (a gap that has since been closed) fail the gate so the
 *     allowlist only shrinks.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const REQUIRED_PRIMITIVES = [
  "sandboxFactory",
  "sandboxProvider",
  "duplexProcess",
  "managedProcess",
  "v2Adapter",
  "conformance",
  "liveTest",
];

/**
 * Known gaps on legacy providers that predate this gate.
 * Key: canonical provider name in `SANDBOX_PROVIDER_PATHS`.
 * Value: map of missing primitive -> reason.
 *
 * Do NOT add entries here for new providers. Delete an entry as soon as the
 * legacy provider closes that gap (stale entries fail CI).
 */
export const LEGACY_PRIMITIVE_GAPS = {
  e2b: {},
  sprites: {
    sandboxProvider: "legacy managed-runtime-sprites exports sandboxFactory without v1 SandboxProviderPort",
    managedProcess: "legacy managed-runtime-sprites does not yet implement startManagedProcess",
    v2Adapter: "legacy managed-runtime-sprites does not yet export a Sandbox SDK v2 ./v2 adapter",
  },
  litebox: {
    sandboxProvider: "legacy sandbox-adapter-litebox predates SandboxProviderPort",
    duplexProcess: "legacy sandbox-adapter-litebox predates SandboxDuplexProcessPort (ACP)",
    managedProcess: "legacy sandbox-adapter-litebox predates SandboxManagedProcessPort",
    v2Adapter: "legacy sandbox-adapter-litebox predates Sandbox SDK v2 ./v2 adapter",
    liveTest: "legacy sandbox-adapter-litebox runs only mocked unit tests inside package",
  },
  boxrun: {
    sandboxProvider: "legacy sandbox-adapter-boxrun predates SandboxProviderPort",
    duplexProcess: "legacy sandbox-adapter-boxrun predates SandboxDuplexProcessPort (ACP)",
    managedProcess: "legacy sandbox-adapter-boxrun predates SandboxManagedProcessPort",
    v2Adapter: "legacy sandbox-adapter-boxrun predates Sandbox SDK v2 ./v2 adapter",
    liveTest: "legacy sandbox-adapter-boxrun has no live certification test yet",
  },
  daytona: {
    sandboxProvider: "legacy sandbox-adapter-daytona predates SandboxProviderPort",
    duplexProcess: "legacy sandbox-adapter-daytona predates SandboxDuplexProcessPort (ACP)",
    managedProcess: "legacy sandbox-adapter-daytona predates SandboxManagedProcessPort",
    v2Adapter: "legacy sandbox-adapter-daytona predates Sandbox SDK v2 ./v2 adapter",
    liveTest: "legacy sandbox-adapter-daytona has no live certification test yet",
  },
  opensandbox: {
    managedProcess: "legacy sandbox-adapter-opensandbox does not yet implement startManagedProcess",
    v2Adapter: "legacy sandbox-adapter-opensandbox does not yet export a Sandbox SDK v2 ./v2 adapter",
    conformance: "legacy sandbox-adapter-opensandbox is not yet registered in provider-conformance.ts",
  },
  groundbox: {
    managedProcess: "legacy sandbox-adapter-groundbox does not yet implement startManagedProcess",
    v2Adapter: "legacy sandbox-adapter-groundbox does not yet export a Sandbox SDK v2 ./v2 adapter",
    conformance: "legacy sandbox-adapter-groundbox is not yet registered in provider-conformance.ts",
  },
  "cloudflare-bridge": {
    sandboxFactory: "cloudflare-bridge composes its factory in apps/main-node/src/components.ts instead of exporting sandboxFactory",
    sandboxProvider: "cloudflare-bridge composes its provider in apps/main-node/src/components.ts instead of exporting sandboxProvider",
    managedProcess: "cloudflare-bridge does not yet implement startManagedProcess",
    v2Adapter: "cloudflare-bridge does not yet export a Sandbox SDK v2 ./v2 adapter",
  },
};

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
 * Inspects one provider package and returns which required primitives it satisfies.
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
    /\bexport\s+(?:const|function)\s+sandboxProvider\b/u.test(combinedSrc)
    || /\bexport\s*\{[^}]*\bsandboxProvider\b/u.test(combinedSrc);

  const hasDuplexProcess = /\bspawnDuplexProcess\s*\(/u.test(combinedSrc);

  const hasManagedProcess = /\bstartManagedProcess\s*\(/u.test(combinedSrc);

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
    sandboxFactory: hasSandboxFactory,
    sandboxProvider: hasSandboxProvider,
    duplexProcess: hasDuplexProcess,
    managedProcess: hasManagedProcess,
    v2Adapter: hasV2AdapterImpl,
    conformance: hasConformance,
    liveTest: hasLiveTest,
  };
}

/** Pure verdict evaluator for easy unit testing. */
export function evaluateProviderPrimitives({
  providers,
  observedByProvider,
  legacyGaps = LEGACY_PRIMITIVE_GAPS,
}) {
  const violations = [];
  const providerSet = new Set(providers);

  for (const provider of providers) {
    const observed = observedByProvider[provider];
    const allowed = legacyGaps[provider] ?? {};
    for (const primitive of REQUIRED_PRIMITIVES) {
      const satisfied = Boolean(observed?.[primitive]);
      const isAllowlisted = Object.prototype.hasOwnProperty.call(allowed, primitive);
      if (!satisfied && !isAllowlisted) {
        violations.push(
          `${provider}: missing required harness primitive "${primitive}" (see CONTRIBUTING.md "Harness primitive completeness"; new providers cannot skip primitives)`,
        );
      } else if (satisfied && isAllowlisted) {
        violations.push(
          `${provider}: stale LEGACY_PRIMITIVE_GAPS entry for "${primitive}" — delete it now that the primitive is implemented`,
        );
      }
    }
    for (const key of Object.keys(allowed)) {
      if (!REQUIRED_PRIMITIVES.includes(key)) {
        violations.push(`${provider}: unknown primitive "${key}" in LEGACY_PRIMITIVE_GAPS`);
      } else if (typeof allowed[key] !== "string" || allowed[key].trim().length === 0) {
        violations.push(`${provider}: LEGACY_PRIMITIVE_GAPS.${key} must explain why it is missing`);
      }
    }
  }

  for (const provider of Object.keys(legacyGaps)) {
    if (!providerSet.has(provider)) {
      violations.push(
        `LEGACY_PRIMITIVE_GAPS references unknown/removed provider "${provider}" — delete stale entry`,
      );
    }
  }

  return violations.sort();
}

export function sandboxProviderPrimitiveViolations(root = process.cwd(), legacyGaps = LEGACY_PRIMITIVE_GAPS) {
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
      legacyGaps,
    }),
  );

  return { canonicalProviders, observedByProvider, violations: violations.sort() };
}

function main() {
  const { canonicalProviders, observedByProvider, violations } = sandboxProviderPrimitiveViolations(process.cwd());
  if (violations.length > 0) {
    throw new Error(
      `Sandbox provider harness primitive gate failed:\n${violations.map((v) => `  - ${v}`).join("\n")}`,
    );
  }
  const fullProviders = canonicalProviders.filter((p) =>
    REQUIRED_PRIMITIVES.every((prim) => observedByProvider[p]?.[prim]),
  );
  console.log(
    `Sandbox provider primitive gate passed: ${canonicalProviders.length} providers checked (${fullProviders.length} full-surface with zero gaps: ${fullProviders.join(", ")}).`,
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
