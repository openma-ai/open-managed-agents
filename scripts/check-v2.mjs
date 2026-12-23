#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Unified Verification & Zero-Drift Architecture Gate.
 *
 * Checks:
 *  1. Formal model checking (--fairness weak) + anti-vacuity mutation testing (--mutate) on all .ilvm specs
 *  2. Compiled ledger (spec/ledger.ilvm) path & zero-drift Markdown verification (spec/invariants.md)
 *  3. Byte-for-byte zero-drift check of generated Rust (kernel + outer bonds) and TypeScript ILVM cores
 *  4. Ring 1 Pure Sans-I/O & Zero-Bond-Coupling boundary check on crates/openma-core
 *  5. Ring 3 Host Port boundary check (api.rs & brain.rs never import concrete openma-bond-* crates)
 *  6. Plugin-first Console boundary check (console/web/src/App.tsx has zero hardcoded Auth/Matter coupling)
 *  7. Cargo workspace tests + wasm32 checks for openma-core & openma-wasm
 *  8. Console Engine (Effect-TS + ILVM) tests, typecheck, and Vite production build
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

const PROTOCOLS = [
  {
    spec: "spec/protocols/kernel/thread_event_log.ilvm",
    emitArgs: ["--emit", "rust"],
    files: [
      {
        committed: "crates/openma-core/src/generated/thread_event_log_v1.rs",
        generatedFile: "thread_event_log_v1.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/environment_bond_lease.ilvm",
    emitArgs: ["--emit", "rust"],
    files: [
      {
        committed: "bonds/env-local/src/generated/environment_bond_lease_v1.rs",
        generatedFile: "environment_bond_lease_v1.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/mcp_bond_discovery.ilvm",
    emitArgs: ["--emit", "rust"],
    files: [
      {
        committed: "bonds/mcp/src/generated/mcp_bond_discovery_v1.rs",
        generatedFile: "mcp_bond_discovery_v1.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/console/console_session_stream.ilvm",
    emitArgs: ["--emit", "ts", "--adapter", "effect"],
    files: [
      {
        committed: "console/engine/src/generated/console_session_stream_v1.ts",
        generatedFile: "console_session_stream_v1.ts",
      },
      {
        committed: "console/engine/src/generated/console_session_stream_v1_effect.ts",
        generatedFile: "console_session_stream_v1_effect.ts",
      },
    ],
  },
];

function run(cmd, args, opts = {}) {
  console.log(`\n==> ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit", ...opts });
}

function walkFiles(dir, ext) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...walkFiles(full, ext));
    } else if (full.endsWith(ext)) {
      results.push(full);
    }
  }
  return results;
}

function checkPureCoreBoundary() {
  console.log("\n==> Checking crates/openma-core pure Sans-I/O & zero-Bond-coupling boundary");
  const forbiddenPatterns = [
    /\btokio\b/,
    /\bsqlx\b/,
    /\breqwest\b/,
    /\bstd::fs\b/,
    /\bstd::net\b/,
    /\bstd::time::SystemTime\b/,
    /\bstd::process\b/,
    /\bHashMap\b/,
    /\bHashSet\b/,
    /\bopenma_bond_/,
    /\bthread_mcp_states\b/,
    /\bmcp_tool_schemas\b/,
    /\bmcp_leases\b/,
    /\benv_leases\b/,
  ];
  const manifest = readFileSync(join(ROOT, "crates/openma-core/Cargo.toml"), "utf8");
  if (/openma-bond-/.test(manifest)) {
    throw new Error("Pure kernel violation: crates/openma-core/Cargo.toml must never depend on outer bonds");
  }
  const files = walkFiles(join(ROOT, "crates/openma-core/src"), ".rs");
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(content)) {
        throw new Error(`Pure Sans-I/O / Ring 1 boundary violation in ${file}: matched forbidden ${pattern}`);
      }
    }
  }
  console.log(`OK: ${files.length} openma-core source files verified pure Sans-I/O and free of outer Bond tables/crates.`);
}

function checkHostPortBoundary() {
  console.log("\n==> Checking crates/openma-host/src/{api,brain}.rs narrow Bond port isolation");
  for (const rel of ["crates/openma-host/src/api.rs", "crates/openma-host/src/brain.rs"]) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    for (const forbidden of [/\bopenma_bond_mcp\b/, /\bopenma_bond_env_local\b/]) {
      if (forbidden.test(src)) {
        throw new Error(`Ring 3 Host port boundary violation in ${rel}: matched forbidden ${forbidden}`);
      }
    }
  }
  console.log("OK: api.rs and brain.rs depend strictly on narrow Ring 3 ports (zero concrete Bond imports).");
}

function checkConsolePluginBoundary() {
  console.log("\n==> Checking console/web/src/App.tsx plugin isolation boundary");
  const appSource = readFileSync(join(ROOT, "console/web/src/App.tsx"), "utf8");
  const forbidden = [/better-auth/, /OpenMatterBondPlugin/, /EnvironmentBondPlugin/, /createApiKeyAuthPlugin/];
  for (const pattern of forbidden) {
    if (pattern.test(appSource)) {
      throw new Error(`Console plugin boundary violation in App.tsx: matched forbidden ${pattern}`);
    }
  }
  console.log("OK: console/web/src/App.tsx has zero hardcoded Auth or Bond implementations.");
}

function checkIlvmZeroDrift() {
  const scratch = mkdtempSync(join(tmpdir(), "openma-v2-ilvm-"));
  try {
    for (const proto of PROTOCOLS) {
      run("ilvm", ["check", proto.spec, "--fairness", "weak"]);
      run("ilvm", ["check", proto.spec, "--fairness", "weak", "--mutate"]);
      run("ilvm", ["build", proto.spec, ...proto.emitArgs, "--out", scratch]);
      for (const f of proto.files) {
        const expected = readFileSync(join(scratch, f.generatedFile), "utf8");
        const actual = readFileSync(join(ROOT, f.committed), "utf8");
        if (expected !== actual) {
          throw new Error(
            `Zero-drift mismatch for ${f.committed}; regenerate with: ilvm build ${proto.spec} ${proto.emitArgs.join(" ")} --out <dir>`,
          );
        }
        console.log(`OK zero-drift: ${f.committed}`);
      }
    }
    run("ilvm", [
      "check",
      "spec/ledger.ilvm",
      "--root",
      ".",
      "--require-prefix",
      "INV-S,INV-L,INV-SEC",
      "--verify-markdown",
      "spec/invariants.md",
    ]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const skipIlvm = process.argv.includes("--no-ilvm");
if (!skipIlvm) {
  checkIlvmZeroDrift();
} else {
  console.log("\n==> Skipping ILVM CLI checks (--no-ilvm)");
}
checkPureCoreBoundary();
checkHostPortBoundary();
checkConsolePluginBoundary();
if (!process.argv.includes("--boundaries-only")) {
  run("cargo", ["test", "--workspace"]);
  run("cargo", ["check", "-p", "openma-core", "--target", "wasm32-unknown-unknown"]);
  run("cargo", ["build", "-p", "openma-wasm", "--target", "wasm32-unknown-unknown"]);
  run("pnpm", ["--dir", "console", "test"]);
  run("pnpm", ["--dir", "console", "typecheck"]);
  run("pnpm", ["--dir", "console", "build"]);
}

console.log("\nALL v2 VERIFICATION GATES PASSED.");
