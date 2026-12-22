#!/usr/bin/env node
/**
 * FVDD Ring-1 static purity, 5-file FSM structure, and spec/invariants.md
 * alignment guard (Verification Slot 1).
 *
 * Ensures PURE_FSM_PACKAGES remain completely isolated from I/O, ambient global
 * types, async/await, wall-clock APIs, RNG, and unapproved dependencies, and
 * ensures every invariant ID in code matches spec/invariants.md bidirectionally.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { extname, join, posix, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const PURE_FSM_PACKAGES = ["packages/session-fsm"];
export const SPEC_INVARIANTS_PATH = "spec/invariants.md";
export const SPEC_LEDGER_PATH = "spec/ledger.ilvm";
export const REQUIRED_FSM_FILES = [
  "state.ts",
  "input.ts",
  "effect.ts",
  "transition.ts",
  "invariants.ts",
];

const BANNED_PATTERNS = [
  { label: "async keyword", regex: /\basync\b/u },
  { label: "await keyword", regex: /\bawait\b/u },
  { label: "Promise construction/helper", regex: /\b(?:new\s+Promise\b|Promise\s*\.)/u },
  { label: "wall-clock/Date access", regex: /\b(?:Date\.now|new\s+Date|performance\.now)\b/u },
  { label: "RNG/crypto access", regex: /\b(?:Math\.random|crypto)\b/u },
  { label: "timer global", regex: /\b(?:setTimeout|setInterval)\b/u },
  { label: "network fetch", regex: /\bfetch\s*\(/u },
  { label: "Node process global", regex: /\bprocess\./u },
  { label: "console I/O", regex: /\bconsole\./u },
];

function normalizePath(p) {
  return p.split(sep).join("/");
}

/** Strip comments from TS source before scanning banned syntax/tokens. */
export function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/^\s*\/\/.*$/gmu, "");
}

export function importSpecifiers(source) {
  const specs = new Set();
  for (const pattern of [
    /\bfrom\s+["']([^"']+)["']/gu,
    /\bimport\s*\(\s*["']([^"']+)["']/gu,
    /\bimport\s+["']([^"']+)["']/gu,
  ]) {
    for (const match of source.matchAll(pattern)) {
      specs.add(match[1]);
    }
  }
  return [...specs];
}

export function extractInvariantIds(source) {
  const ids = new Set();
  for (const match of source.matchAll(/\bINV-(?:SEC|S|L)[0-9]+\b/gu)) {
    ids.add(match[0]);
  }
  return ids;
}

/**
 * Split a Markdown table row (`| a | b | ... |`) into trimmed cells while
 * preserving escaped pipes (`\|`) and pipes inside inline backtick spans.
 */
function splitMarkdownRow(line) {
  const inner = line.endsWith("|") ? line.slice(1, -1) : line.slice(1);
  const cells = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length && inner[i + 1] === "|" && !inCode) {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Parse markdown table rows from `spec/invariants.md`.
 * Supports both:
 * - 7-column ILVM-generated ledger table:
 *   `ID | Category | Plain-Language Guarantee | Formal Statement | Core Module / Formal Target | Verification Gate | Negative Anti-Vacuity Test`
 * - Legacy 6-column table:
 *   `ID | Category | Statement | Core Owner | Verification Slot & Gate | Anti-Vacuity Negative Case`
 */
export function parseSpecInvariants(markdown) {
  const entries = [];
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cells = splitMarkdownRow(line);
    if (cells.length < 4) continue;
    const idMatch = /^(?:`|)(INV-(?:SEC|S|L)[0-9]+)(?:`|)$/u.exec(cells[0]);
    if (!idMatch) continue;
    if (cells.length >= 7) {
      entries.push({
        id: idMatch[1],
        category: cells[1],
        guarantee: cells[2],
        formal: cells[3],
        statement: cells[3] || cells[2],
        owner: cells[4],
        gate: cells[5] ?? "",
        negativeCase: cells[6] ?? "",
      });
    } else {
      entries.push({
        id: idMatch[1],
        category: cells[1],
        statement: cells[2],
        owner: cells[3],
        gate: cells[4] ?? "",
        negativeCase: cells[5] ?? "",
      });
    }
  }
  return entries;
}

function collectTsFiles(dir) {
  const files = [];
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if ([".ts", ".mts"].includes(extname(entry.name)) && !entry.name.endsWith(".d.ts")) {
      files.push(full);
    }
  }
  return files;
}

export function checkFvddBoundaries(root = process.cwd(), options = {}) {
  const purePackages = options.purePackages ?? PURE_FSM_PACKAGES;
  const specPath = options.specPath ?? SPEC_INVARIANTS_PATH;
  const ledgerPath = options.ledgerPath !== undefined
    ? options.ledgerPath
    : (options.specPath === undefined ? SPEC_LEDGER_PATH : null);
  const violations = [];

  if (ledgerPath !== null) {
    const fullLedgerPath = join(root, ledgerPath);
    if (!existsSync(fullLedgerPath)) {
      violations.push(`${ledgerPath}: missing Ring-0 compiled ILVM ledger`);
    }
  }

  const fullSpecPath = join(root, specPath);
  let specEntries = [];
  if (!existsSync(fullSpecPath)) {
    violations.push(`${specPath}: missing Ring-0 invariant ledger`);
  } else {
    specEntries = parseSpecInvariants(readFileSync(fullSpecPath, "utf8"));
    if (specEntries.length === 0) {
      violations.push(`${specPath}: no INV-* rows found in invariant ledger`);
    }
  }
  const specById = new Map(specEntries.map((entry) => [entry.id, entry]));

  const purePackageNames = new Set();
  for (const pkgDir of purePackages) {
    const pkgJsonPath = join(root, pkgDir, "package.json");
    if (!existsSync(pkgJsonPath)) {
      violations.push(`${pkgDir}/package.json: missing manifest`);
      continue;
    }
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    if (typeof pkgJson.name === "string") purePackageNames.add(pkgJson.name);
  }

  const codeInvariantsByFile = new Map();

  for (const pkgDir of purePackages) {
    const pkgJsonPath = join(root, pkgDir, "package.json");
    if (existsSync(pkgJsonPath)) {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
        if (!purePackageNames.has(dep)) {
          violations.push(`${pkgDir}/package.json: unapproved external runtime dependency "${dep}"`);
        }
      }
    }

    const tsconfigPath = join(root, pkgDir, "tsconfig.json");
    if (!existsSync(tsconfigPath)) {
      violations.push(`${pkgDir}/tsconfig.json: missing compiler config (must isolate ambient global types)`);
    } else {
      const tsconfig = JSON.parse(readFileSync(tsconfigPath, "utf8"));
      const types = tsconfig.compilerOptions?.types;
      if (!Array.isArray(types) || types.length !== 0) {
        violations.push(`${pkgDir}/tsconfig.json: compilerOptions.types must be [] to block ambient Node/CF I/O types`);
      }
    }

    const srcDir = join(root, pkgDir, "src");
    if (!existsSync(srcDir)) {
      violations.push(`${pkgDir}/src: missing source directory`);
      continue;
    }

    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const requiredFile of REQUIRED_FSM_FILES) {
        const expected = join(srcDir, entry.name, requiredFile);
        if (!existsSync(expected)) {
          violations.push(`${posix.join(pkgDir, "src", entry.name, requiredFile)}: missing required FVDD 5-file FSM module`);
        }
      }
      const expectedBfsTest = join(root, pkgDir, "test", `${entry.name}.bfs.test.ts`);
      if (!existsSync(expectedBfsTest)) {
        violations.push(`${posix.join(pkgDir, "test", `${entry.name}.bfs.test.ts`)}: missing Slot 2 BFS verification suite for Ring-1 FSM`);
      }
    }

    for (const filePath of collectTsFiles(srcDir)) {
      const relPath = normalizePath(filePath.slice(root.length + 1));
      const raw = readFileSync(filePath, "utf8");
      const stripped = stripComments(raw);

      for (const { label, regex } of BANNED_PATTERNS) {
        if (regex.test(stripped)) {
          violations.push(`${relPath}: impure construct (${label}) is forbidden in Ring-1 core`);
        }
      }

      for (const specifier of importSpecifiers(stripped)) {
        const isRelative = specifier.startsWith(".");
        const isPurePeer = [...purePackageNames].some(
          (name) => specifier === name || specifier.startsWith(`${name}/`),
        );
        if (!isRelative && !isPurePeer) {
          violations.push(`${relPath}: non-pure import "${specifier}" is forbidden in Ring-1 core`);
        }
      }

      if (relPath.endsWith("/invariants.ts")) {
        const ids = extractInvariantIds(raw);
        codeInvariantsByFile.set(relPath, ids);
        for (const id of ids) {
          if (specById.size > 0 && !specById.has(id)) {
            violations.push(`${relPath}: references invariant ${id} absent from ${specPath}`);
          }
        }
      }
    }
  }

  for (const entry of specEntries) {
    if (entry.gate.trim().length === 0) {
      violations.push(`${specPath}: ${entry.id} is missing a Verification Slot & Gate mapping`);
    }
    if (!/\btest_neg_[a-z0-9_]+\b/u.test(entry.negativeCase)) {
      violations.push(`${specPath}: ${entry.id} is missing an anti-vacuity test_neg_* case`);
    }
    for (const pkgDir of purePackages) {
      const prefix = `${pkgDir}/src/`;
      const ownerMatches = entry.owner.match(new RegExp(`${prefix.replaceAll("/", "\\/")}[^\\s,\`]+`, "gu")) ?? [];
      for (const ownerPath of ownerMatches) {
        if (!ownerPath.endsWith("/invariants.ts")) continue;
        const ids = codeInvariantsByFile.get(ownerPath);
        if (!ids || !ids.has(entry.id)) {
          violations.push(`${specPath}: ${entry.id} lists owner ${ownerPath}, but ${entry.id} is not checked in that file`);
        }
      }
    }
  }

  return {
    violations,
    purePackagesCount: purePackages.length,
    specInvariantsCount: specEntries.length,
  };
}

export function main() {
  const result = checkFvddBoundaries(process.cwd());
  if (result.violations.length > 0) {
    throw new Error(
      `FVDD boundary check failed:\n${result.violations.map((v) => `  - ${v}`).join("\n")}`,
    );
  }
  console.log(
    `FVDD boundary check passed: ${result.purePackagesCount} Ring-1 pure package(s), ${result.specInvariantsCount} spec invariants aligned.`,
  );
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (entry && import.meta.url === entry) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
