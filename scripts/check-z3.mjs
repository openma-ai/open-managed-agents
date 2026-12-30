#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Z3 SMT Unbounded k-Induction & BMC Verification Gate.
 *
 * Runs `ilvm check <spec> --smt` with Z3 across EVERY `.ilvm` protocol under `spec/protocols/`:
 *   - Default (26/29 specs): requires `PROVED_UNBOUNDED` via k-induction (inductive proof for all depths).
 *   - Explicitly tracked complex specs (3/29): verified via Z3 Bounded Model Checking (`SAFE_BOUNDED` at depth 12)
 *     alongside exhaustive untruncated BFS + weak-fairness Tarjan SCC + 100% mutation in `scripts/check-v2.mjs`.
 *   - Any newly added `.ilvm` spec automatically defaults to requiring `PROVED_UNBOUNDED`.
 *
 * Usage:
 *   node scripts/check-z3.mjs
 *   node scripts/check-z3.mjs --json
 */

import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const JSON_OUTPUT = process.argv.includes("--json");

// Specs that prove PROVED_UNBOUNDED at a higher k-induction depth than the default.
const KINDUCTION_DEPTH_OVERRIDES = new Map([
  ["spec/protocols/bonds/speculative_cow_exec.ilvm", 8],
  ["spec/protocols/kernel/model_stream_protocol.ilvm", 8],
  ["spec/protocols/kernel/thread_wakeup_scheduler.ilvm", 8],
]);

// Specs whose inductive step currently exhibits unreachable spurious states at k<=8;
// verified soundly via Z3 BMC@12 here AND exhaustively via untruncated BFS+SCC+mutate in check-v2.mjs.
const BMC_ONLY_SPECS = new Map([
  ["spec/protocols/bonds/mcp_bond_discovery.ilvm", 12],
  ["spec/protocols/console/console_session_stream.ilvm", 12],
  ["spec/protocols/kernel/thread_event_log.ilvm", 12],
]);

function walkIlvmSpecs(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkIlvmSpecs(full));
    } else if (full.endsWith(".ilvm")) {
      out.push(relative(ROOT, full).replaceAll("\\", "/"));
    }
  }
  return out.sort();
}

function assertToolAvailable(cmd, args) {
  try {
    return execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", timeout: 10_000 }).trim();
  } catch (err) {
    throw new Error(
      `Required tool '${cmd}' is not available on PATH: ${err.message}`,
    );
  }
}

const ilvmVersion = assertToolAvailable("ilvm", ["--version"]);
const z3Version = assertToolAvailable("z3", ["--version"]);

const specs = walkIlvmSpecs(join(ROOT, "spec/protocols"));
if (specs.length === 0) {
  throw new Error("No .ilvm specs found under spec/protocols");
}

// Guard against stale entries in override maps.
for (const key of [...KINDUCTION_DEPTH_OVERRIDES.keys(), ...BMC_ONLY_SPECS.keys()]) {
  if (!specs.includes(key)) {
    throw new Error(`Stale spec entry in check-z3.mjs configuration: ${key}`);
  }
}

const results = [];
let provedUnbounded = 0;
let safeBounded = 0;
const failures = [];
const tStart = Date.now();

if (!JSON_OUTPUT) {
  console.log(`==> OpenMA v2 Z3 SMT Verification Gate (${ilvmVersion} | ${z3Version})`);
  console.log(`==> Checking ${specs.length} .ilvm protocols under spec/protocols/\n`);
}

for (const spec of specs) {
  const bmcDepth = BMC_ONLY_SPECS.get(spec);
  const mode = bmcDepth ? "bmc" : "kinduction";
  const depth = bmcDepth ?? KINDUCTION_DEPTH_OVERRIDES.get(spec) ?? null;
  const expectedStatus = bmcDepth ? "SAFE_BOUNDED" : "PROVED_UNBOUNDED";

  const args = ["check", spec, "--smt", "--mode", mode, "--solver", "z3", "--format", "json"];
  if (depth !== null) {
    args.push("--depth", String(depth));
  }

  const t0 = Date.now();
  let parsed = null;
  let errorMsg = null;
  try {
    const out = execFileSync("ilvm", args, {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    parsed = JSON.parse(out);
  } catch (err) {
    const rawOut = (err.stdout || "").toString().trim();
    try {
      parsed = rawOut ? JSON.parse(rawOut) : null;
    } catch {
      parsed = null;
    }
    errorMsg = parsed?.detail || (err.stderr || err.message || "ilvm check failed").toString().trim();
  }

  const elapsedMs = Date.now() - t0;
  const status = parsed?.status || "ERROR";
  const ok = status === expectedStatus;

  const entry = {
    spec,
    mode,
    depth,
    expectedStatus,
    status,
    elapsedMs,
    solveMs: parsed?.solve_ms ?? null,
    ok,
    error: ok ? null : errorMsg || `expected ${expectedStatus}, got ${status}`,
  };
  results.push(entry);

  if (ok) {
    if (status === "PROVED_UNBOUNDED") provedUnbounded += 1;
    else safeBounded += 1;
  } else {
    failures.push(entry);
  }

  if (!JSON_OUTPUT) {
    const tag = ok ? "PASS" : "FAIL";
    const depthLabel = depth !== null ? `@${depth}` : "";
    console.log(
      `[${tag}] ${spec.padEnd(54)} ${mode}${depthLabel} -> ${status} (${elapsedMs}ms)`,
    );
    if (!ok && entry.error) {
      console.error(`       detail: ${entry.error}`);
    }
  }
}

const totalMs = Date.now() - tStart;
const summary = {
  ok: failures.length === 0,
  ilvmVersion,
  z3Version,
  totalSpecs: specs.length,
  provedUnbounded,
  safeBounded,
  failed: failures.length,
  totalMs,
  results,
};

if (JSON_OUTPUT) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(
    `\nSummary: ${provedUnbounded} PROVED_UNBOUNDED + ${safeBounded} SAFE_BOUNDED (bmc@12) = ${provedUnbounded + safeBounded}/${specs.length} verified in ${totalMs}ms.`,
  );
}

if (failures.length > 0) {
  process.exit(1);
}
