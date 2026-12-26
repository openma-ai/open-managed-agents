#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Minimal Composable Bundle Builder.
 *
 * Builds minimal, feature-pruned native binaries (`openma-host`) or WebAssembly kernels
 * (`openma_wasm.wasm`) with optional compile-time preset LLM defaults (`OPENMA_PRESET_PROVIDER`,
 * `OPENMA_PRESET_MODEL`, `OPENMA_PRESET_BASE_URL`).
 *
 * Usage:
 *   node scripts/build-minimal.mjs --preset <name> [--llm anthropic|openai|gemini|all|none] \
 *     [--model <model-id>] [--base-url <url>] [--db <db-url>] [--bonds <csv>] [--profile slim-release|release]
 *
 * Presets:
 *   - nano           : `openma-host` (0 SQL drivers / inmemory, 1 LLM, 0 Bonds)
 *   - slim-sqlite    : `openma-host` (SQLite only, auto-creates `sqlite://./.openma/openma.db`, 1 LLM, 0 Bonds)
 *   - slim-postgres  : `openma-host` (PostgreSQL only, 1 LLM, 0 Bonds)
 *   - full-host      : `openma-host` (all 3 DBs, all 3 LLMs, all 6 Bonds including ACP)
 *   - acp-client     : standalone `openma-acp` remote ACP 2.0 stdio bridge (Martty/Zed/T3 Code)
 *   - edge-cf        : `openma-wasm` (D1 DDL only, 1 LLM, wasm32-unknown-unknown)
 *   - edge-vercel    : `openma-wasm` (Postgres DDL only, 1 LLM, wasm32-unknown-unknown)
 *   - full-wasm      : `openma-wasm` (all 4 DDLs, all 3 LLMs, wasm32-unknown-unknown)
 */

import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

function parseArgs(argv) {
  const opts = {
    preset: "slim-sqlite",
    llm: "anthropic",
    model: "",
    baseUrl: "",
    db: "",
    bonds: "",
    profile: "slim-release",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--preset" && argv[i + 1]) opts.preset = argv[++i];
    else if (a === "--llm" && argv[i + 1]) opts.llm = argv[++i];
    else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (a === "--base-url" && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (a === "--db" && argv[i + 1]) opts.db = argv[++i];
    else if (a === "--bonds" && argv[i + 1]) opts.bonds = argv[++i];
    else if (a === "--profile" && argv[i + 1]) opts.profile = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/build-minimal.mjs --preset <nano|slim-sqlite|slim-postgres|full-host|acp-client|edge-cf|edge-vercel|full-wasm> [--llm anthropic|openai|gemini|all|none] [--model <id>] [--base-url <url>] [--db <url>] [--bonds env-local,mcp,acp,...]",
      );
      process.exit(0);
    }
  }
  return opts;
}

function llmFeatures(llm) {
  const norm = llm.trim().toLowerCase();
  if (norm === "none") return [];
  if (norm === "all") return ["all-llm"];
  const map = {
    anthropic: "llm-anthropic",
    openai: "llm-openai",
    "openai-compat": "llm-openai",
    "openai-responses": "llm-openai",
    gemini: "llm-gemini",
    google: "llm-gemini",
  };
  const out = [];
  for (const part of norm.split(",").map((s) => s.trim()).filter(Boolean)) {
    const feat = map[part];
    if (!feat) throw new Error(`Unknown --llm '${part}' (expected anthropic, openai, gemini, all, none)`);
    if (!out.includes(feat)) out.push(feat);
  }
  return out;
}

function bondFeatures(bondsCsv) {
  if (!bondsCsv.trim()) return [];
  const valid = new Set(["env-local", "mcp", "code-mode", "matter", "server-tool", "acp"]);
  return bondsCsv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((b) => {
      const clean = b.replace(/^bond-/, "");
      if (!valid.has(clean)) throw new Error(`Unknown bond '${b}'`);
      return `bond-${clean}`;
    });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const isWasm = ["edge-cf", "edge-vercel", "full-wasm"].includes(opts.preset);
  const isAcpClient = opts.preset === "acp-client";
  const pkg = isWasm ? "openma-wasm" : isAcpClient ? "openma-bond-acp" : "openma-host";
  const profile = isWasm ? "wasm-release" : opts.profile;

  const features = [];
  let useDefault = false;
  switch (opts.preset) {
    case "nano":
      features.push(...llmFeatures(opts.llm), ...bondFeatures(opts.bonds));
      break;
    case "slim-sqlite":
      features.push("db-sqlite", ...llmFeatures(opts.llm), ...bondFeatures(opts.bonds));
      break;
    case "slim-postgres":
      features.push("db-postgres", ...llmFeatures(opts.llm), ...bondFeatures(opts.bonds));
      break;
    case "full-host":
      useDefault = true;
      break;
    case "acp-client":
      useDefault = true;
      break;
    case "edge-cf":
      features.push("ddl-d1", ...llmFeatures(opts.llm));
      break;
    case "edge-vercel":
      features.push("ddl-postgres", ...llmFeatures(opts.llm));
      break;
    case "full-wasm":
      useDefault = true;
      break;
    default:
      throw new Error(`Unknown preset '${opts.preset}'`);
  }

  const cargoArgs = ["build", "-p", pkg, "--profile", profile];
  if (isWasm) {
    cargoArgs.push("--target", "wasm32-unknown-unknown");
  }
  if (!useDefault) {
    cargoArgs.push("--no-default-features");
    if (features.length > 0) {
      cargoArgs.push("--features", features.join(","));
    }
  }

  const env = { ...process.env };
  if (!useDefault && opts.llm && !["all", "none"].includes(opts.llm) && !opts.llm.includes(",")) {
    env.OPENMA_PRESET_PROVIDER = opts.llm;
  }
  if (opts.model) env.OPENMA_PRESET_MODEL = opts.model;
  if (opts.baseUrl) env.OPENMA_PRESET_BASE_URL = opts.baseUrl;
  const presetDb = opts.db || (opts.preset === "slim-sqlite" ? "sqlite://./.openma/openma.db" : "");
  if (presetDb) env.OPENMA_PRESET_DB_URL = presetDb;

  console.log(`==> cargo ${cargoArgs.join(" ")}`);
  execFileSync("cargo", cargoArgs, { cwd: ROOT, env, stdio: "inherit" });

  const metaRaw = execFileSync("cargo", ["metadata", "--format-version=1", "--no-deps"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const targetDir = JSON.parse(metaRaw).target_directory;
  const artifactPath = isWasm
    ? join(targetDir, "wasm32-unknown-unknown", profile, "openma_wasm.wasm")
    : isAcpClient
      ? join(targetDir, profile, "openma-acp")
      : join(targetDir, profile, "openma-host");
  const sizeBytes = statSync(artifactPath).size;
  const sizeLabel =
    sizeBytes >= 1024 * 1024
      ? `${(sizeBytes / 1024 / 1024).toFixed(2)} MiB`
      : `${(sizeBytes / 1024).toFixed(1)} KiB`;

  console.log(
    `OK built preset=${opts.preset} pkg=${pkg} features=[${useDefault ? "default" : features.join(",")}] -> ${artifactPath} (${sizeLabel})`,
  );
}

main();
