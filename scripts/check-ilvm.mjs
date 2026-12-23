#!/usr/bin/env node
/**
 * ILVM compiled ledger, Ring-1 AST/purity, protocol verification, and
 * zero-drift TypeScript codegen gate.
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
 *   4. For each `spec/protocols/*.ilvm` file (if present):
 *      - `ilvm check <file> --fairness weak` (BFS + Tarjan SCC liveness)
 *      - `ilvm check <file> --fairness weak --mutate` (anti-vacuity mutation gate)
 *   5. For each `spec/protocols/*.ilvm` with a mapped generated TS target under
 *      `packages/session-runtime-contract/src/ilvm/`:
 *      - `ilvm build <file> --emit ts --out <tmpDir>` and assert byte-for-byte
 *        equality with the committed TypeScript file.
 */

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, posix, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const ILVM_VERSION = "v1.1.0";
export const ILVM_RELEASE_URL = `https://github.com/hrhrng/ilvm/releases/tag/${ILVM_VERSION}`;
export const SPEC_LEDGER_PATH = "spec/ledger.ilvm";
export const SPEC_INVARIANTS_PATH = "spec/invariants.md";
export const SPEC_PROTOCOLS_DIR = "spec/protocols";
export const RING1_FSM_SRC_DIR = "packages/session-fsm/src";
export const GENERATED_ILVM_TS_DIR = "packages/session-runtime-contract/src/ilvm";

/**
 * Explicit zero-drift codegen targets that MUST exist when their protocol spec
 * exists (so accidentally deleting the generated TS file fails closed instead
 * of silently skipping the drift check). Additional `spec/protocols/*.ilvm`
 * specs with a matching `<module>_v<version>.ts` file under
 * `GENERATED_ILVM_TS_DIR` are also discovered automatically.
 */
export const REQUIRED_PROTOCOL_TS_TARGETS = Object.freeze({
  "spec/protocols/node_turn_lifecycle.ilvm": `${GENERATED_ILVM_TS_DIR}/node_turn_lifecycle_v1.ts`,
  "spec/protocols/cf_turn_settlement.ilvm": `${GENERATED_ILVM_TS_DIR}/cf_turn_settlement_v1.ts`,
});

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
 * Parse `module <name> version <n>` from an `.ilvm` protocol spec.
 */
export function parseProtocolModuleHeader(source) {
  const match = /^\s*module\s+([A-Za-z0-9_]+)\s+version\s+([0-9]+)\b/mu.exec(source);
  if (!match) return null;
  return { name: match[1], version: match[2], emittedFile: `${match[1]}_v${match[2]}.ts` };
}

/**
 * Discover protocol specs under `spec/protocols/` that map to a generated TS
 * core under `packages/session-runtime-contract/src/ilvm/`.
 */
export function discoverProtocolTsTargets(root = process.cwd()) {
  const targets = [];
  for (const protocolPath of discoverProtocolSpecs(root)) {
    const explicitTarget = REQUIRED_PROTOCOL_TS_TARGETS[protocolPath];
    const source = readFileSync(join(root, protocolPath), "utf8");
    const header = parseProtocolModuleHeader(source);

    if (explicitTarget !== undefined) {
      const emittedFile = header?.emittedFile ?? posix.basename(explicitTarget);
      targets.push({ protocolPath, emittedFile, targetPath: explicitTarget });
      continue;
    }

    if (header !== null) {
      const candidateTarget = posix.join(GENERATED_ILVM_TS_DIR, header.emittedFile);
      if (existsSync(join(root, candidateTarget))) {
        targets.push({
          protocolPath,
          emittedFile: header.emittedFile,
          targetPath: candidateTarget,
        });
      }
    }
  }
  return targets;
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
      name: `protocol BFS & liveness check (${protocolPath})`,
      args: ["check", protocolPath, "--fairness", "weak"],
    });
    checks.push({
      name: `protocol mutation check (${protocolPath})`,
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

/**
 * Emit TS for a protocol spec into a temporary directory and assert
 * byte-for-byte equality against the committed target file.
 */
export function verifyProtocolTsZeroDrift({
  root = process.cwd(),
  bin,
  target,
  env = process.env,
  spawn = spawnSync,
  log = (msg) => console.log(msg),
  errorLog = (msg) => console.error(msg),
}) {
  const checkName = `zero-drift TS codegen (${target.protocolPath} -> ${target.targetPath})`;
  const committedFullPath = join(root, target.targetPath);
  const regenCmd = `ilvm build ${target.protocolPath} --emit ts --out ${GENERATED_ILVM_TS_DIR}`;

  if (!existsSync(committedFullPath)) {
    errorLog(
      `[ilvm] ${checkName} failed: missing committed file ${target.targetPath}. Regenerate with: ${regenCmd}`,
    );
    return { ok: false, exitCode: 1, failedCheck: checkName };
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "oma-ilvm-ts-"));
  try {
    const args = ["build", target.protocolPath, "--emit", "ts", "--out", tmpDir];
    log(`[ilvm] ${checkName}: ${bin} ${args.join(" ")}`);
    const result = spawn(bin, args, {
      cwd: root,
      stdio: "inherit",
      env,
    });
    if (result.error) {
      errorLog(`[ilvm] failed to execute "${checkName}": ${result.error.message}`);
      return { ok: false, exitCode: 1, failedCheck: checkName };
    }
    if (result.status !== 0) {
      errorLog(`[ilvm] check failed (${checkName}, exit ${result.status ?? 1})`);
      return { ok: false, exitCode: result.status ?? 1, failedCheck: checkName };
    }

    const emittedFullPath = join(tmpDir, target.emittedFile);
    if (!existsSync(emittedFullPath)) {
      errorLog(
        `[ilvm] ${checkName} failed: expected emitted file ${target.emittedFile} was not produced in ${tmpDir}.`,
      );
      return { ok: false, exitCode: 1, failedCheck: checkName };
    }

    const expectedBytes = readFileSync(emittedFullPath);
    const committedBytes = readFileSync(committedFullPath);
    if (Buffer.compare(expectedBytes, committedBytes) !== 0) {
      errorLog(
        `[ilvm] ${checkName} failed: ${target.targetPath} drifted from ${target.protocolPath}. Regenerate with: ${regenCmd}`,
      );
      return { ok: false, exitCode: 1, failedCheck: checkName };
    }

    return { ok: true, exitCode: 0 };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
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

  const tsTargets = discoverProtocolTsTargets(root);
  for (const target of tsTargets) {
    const drift = verifyProtocolTsZeroDrift({
      root,
      bin,
      target,
      env,
      spawn,
      log,
      errorLog,
    });
    if (!drift.ok) {
      return {
        ok: false,
        exitCode: drift.exitCode,
        skipped: false,
        binary: bin,
        failedCheck: drift.failedCheck,
      };
    }
  }

  const totalChecks = checks.length + tsTargets.length;
  log(`[ilvm] passed all ${totalChecks} check(s).`);
  return { ok: true, exitCode: 0, skipped: false, binary: bin, checksRun: totalChecks };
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
