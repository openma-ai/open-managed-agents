#!/usr/bin/env node
/**
 * ILVM compiled ledger, Ring-1 AST/purity, and protocol verification gate.
 *
 * Resolves `ilvm` in order:
 *   1. `process.env.ILVM_BIN`
 *   2. `ilvm` on `PATH`
 *   3. `$HOME/.local/bin/ilvm`
 *
 * When `ilvm` is not installed:
 *   - Fails closed (exit 1) if `--require` is passed or `CI=true` / `CI=1`.
 *   - Otherwise prints an install hint for `hrhrng/ilvm` `v1.1.0` and exits 0.
 *
 * When `ilvm` is found, runs sequentially (fail-fast):
 *   1. `ilvm check spec/ledger.ilvm --root . --require-prefix INV-S,INV-L,INV-SEC --verify-markdown spec/invariants.md`
 *   2. `ilvm build spec/ledger.ilvm --emit markdown --out spec/invariants.md --check`
 *   3. `ilvm fsm-scan packages/session-fsm/src --ast --purity-check`
 *   4. For each `spec/protocols/*.ilvm` file (if present): `ilvm check <file> --fairness weak --mutate`
 */

import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, posix, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const ILVM_VERSION = "v1.1.0";
export const ILVM_RELEASE_URL = `https://github.com/hrhrng/ilvm/releases/tag/${ILVM_VERSION}`;
export const SPEC_LEDGER_PATH = "spec/ledger.ilvm";
export const SPEC_INVARIANTS_PATH = "spec/invariants.md";
export const SPEC_PROTOCOLS_DIR = "spec/protocols";
export const RING1_FSM_SRC_DIR = "packages/session-fsm/src";

export function isCiEnv(env = process.env) {
  return env.CI === "true" || env.CI === "1";
}

function isExecutableFile(filePath, platform = process.platform) {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function searchPath(binaryName, pathValue, platform = process.platform) {
  if (!pathValue) return null;
  const pathDelimiter = platform === "win32" ? ";" : delimiter;
  for (const rawDir of pathValue.split(pathDelimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = join(dir, binaryName);
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return null;
}

/**
 * Resolve the `ilvm` executable in order:
 *   1. `env.ILVM_BIN`
 *   2. `ilvm` on `env.PATH`
 *   3. `$HOME/.local/bin/ilvm`
 */
export function resolveIlvmBinary(env = process.env, options = {}) {
  const platform = options.platform ?? process.platform;
  const binName = platform === "win32" ? "ilvm.exe" : "ilvm";

  const explicit = env.ILVM_BIN?.trim();
  if (explicit) {
    if (explicit.includes("/") || explicit.includes("\\") || existsSync(explicit)) {
      return isExecutableFile(explicit, platform) ? explicit : null;
    }
    return searchPath(explicit, env.PATH, platform);
  }

  const fromPath = searchPath(binName, env.PATH, platform);
  if (fromPath) return fromPath;

  const home = env.HOME !== undefined
    ? env.HOME.trim()
    : (options.homedir ? options.homedir() : homedir());
  if (home) {
    const localCandidate = join(home, ".local", "bin", binName);
    if (isExecutableFile(localCandidate, platform)) return localCandidate;
  }

  return null;
}

/**
 * Discover `.ilvm` protocol specs under `spec/protocols/` (sorted deterministically).
 */
export function discoverProtocolSpecs(root = process.cwd()) {
  const protocolsRoot = join(root, SPEC_PROTOCOLS_DIR);
  if (!existsSync(protocolsRoot)) return [];
  const results = [];
  const walk = (dir, relPrefix) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, "en"),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = posix.join(relPrefix, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile() && entry.name.endsWith(".ilvm")) {
        results.push(rel.split(sep).join("/"));
      }
    }
  };
  walk(protocolsRoot, SPEC_PROTOCOLS_DIR);
  return results.sort((a, b) => a.localeCompare(b, "en"));
}

/**
 * Build the ordered list of ILVM CLI checks to run against `root`.
 */
export function buildIlvmChecks(root = process.cwd()) {
  const checks = [
    {
      name: "compiled ledger & markdown view verification",
      args: [
        "check",
        SPEC_LEDGER_PATH,
        "--root",
        ".",
        "--require-prefix",
        "INV-S,INV-L,INV-SEC",
        "--verify-markdown",
        SPEC_INVARIANTS_PATH,
      ],
    },
    {
      name: "compiled ledger zero-drift build check",
      args: [
        "build",
        SPEC_LEDGER_PATH,
        "--emit",
        "markdown",
        "--out",
        SPEC_INVARIANTS_PATH,
        "--check",
      ],
    },
    {
      name: "Ring-1 FSM AST & purity scan",
      args: ["fsm-scan", RING1_FSM_SRC_DIR, "--ast", "--purity-check"],
    },
  ];

  for (const protocolPath of discoverProtocolSpecs(root)) {
    checks.push({
      name: `protocol check (${protocolPath})`,
      args: ["check", protocolPath, "--fairness", "weak", "--mutate"],
    });
  }

  return checks;
}

export function formatInstallHint(env = process.env) {
  const explicit = env.ILVM_BIN?.trim();
  const prefix = explicit
    ? `ILVM_BIN="${explicit}" was not found or is not executable.`
    : "ilvm executable not found (checked ILVM_BIN, PATH, and $HOME/.local/bin/ilvm).";
  return [
    prefix,
    `Install hrhrng/ilvm ${ILVM_VERSION} from ${ILVM_RELEASE_URL} into $HOME/.local/bin/ilvm (or set ILVM_BIN).`,
  ].join(" ");
}

export function runIlvmChecks({
  root = process.cwd(),
  argv = [],
  env = process.env,
  spawn = spawnSync,
  log = (msg) => console.log(msg),
  errorLog = (msg) => console.error(msg),
  resolveBinary = resolveIlvmBinary,
} = {}) {
  const required = argv.includes("--require") || isCiEnv(env);
  const bin = resolveBinary(env);

  if (!bin) {
    const hint = formatInstallHint(env);
    if (required) {
      errorLog(`ILVM gate failed (required): ${hint}`);
      return { ok: false, exitCode: 1, skipped: false, reason: "missing_binary" };
    }
    log(`[ilvm] skipped locally: ${hint}`);
    return { ok: true, exitCode: 0, skipped: true, reason: "missing_binary" };
  }

  const checks = buildIlvmChecks(root);
  for (const check of checks) {
    log(`[ilvm] ${check.name}: ${bin} ${check.args.join(" ")}`);
    const result = spawn(bin, check.args, {
      cwd: root,
      stdio: "inherit",
      env,
    });
    if (result.error) {
      errorLog(`[ilvm] failed to execute "${check.name}": ${result.error.message}`);
      return {
        ok: false,
        exitCode: 1,
        skipped: false,
        binary: bin,
        failedCheck: check.name,
      };
    }
    if (result.status !== 0) {
      errorLog(`[ilvm] check failed (${check.name}, exit ${result.status ?? 1})`);
      return {
        ok: false,
        exitCode: result.status ?? 1,
        skipped: false,
        binary: bin,
        failedCheck: check.name,
      };
    }
  }

  log(`[ilvm] passed all ${checks.length} check(s).`);
  return { ok: true, exitCode: 0, skipped: false, binary: bin, checksRun: checks.length };
}

export function main(argv = process.argv.slice(2), root = process.cwd(), env = process.env) {
  const result = runIlvmChecks({ root, argv, env });
  if (!result.ok) {
    process.exit(result.exitCode);
  }
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (entry && import.meta.url === entry) {
  main();
}
