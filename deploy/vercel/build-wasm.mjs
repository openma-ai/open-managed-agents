#!/usr/bin/env node
/**
 * Builds the pure Ring 1 Rust WASM kernel (`openma-wasm`, release profile),
 * copies `openma_wasm.wasm` into `deploy/vercel/src/`, and emits the exact
 * zero-drift PostgreSQL migration SQL (`migrations/0001_v2_kernel_postgres.sql`)
 * directly from the compiled WASM module.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";

const VERCEL_DIR = import.meta.dirname;
const ROOT = resolve(VERCEL_DIR, "../..");

const wasmFeatures = (process.env.OPENMA_WASM_FEATURES || "").trim();
const cargoArgs = [
  "build",
  "-p",
  "openma-wasm",
  "--target",
  "wasm32-unknown-unknown",
  "--profile",
  "wasm-release",
];
if (wasmFeatures) {
  cargoArgs.push("--no-default-features", "--features", wasmFeatures);
}
execFileSync("cargo", cargoArgs, { cwd: ROOT, stdio: "inherit" });

const metaRaw = execFileSync("cargo", ["metadata", "--format-version=1", "--no-deps"], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});
const targetDir = JSON.parse(metaRaw).target_directory;
const srcWasm = resolve(targetDir, "wasm32-unknown-unknown/wasm-release/openma_wasm.wasm");
const dstDir = resolve(VERCEL_DIR, "src");
mkdirSync(dstDir, { recursive: true });
const dstWasm = resolve(dstDir, "openma_wasm.wasm");
const wasmBytes = readFileSync(srcWasm);
if (!existsSync(dstWasm) || !readFileSync(dstWasm).equals(wasmBytes)) {
  writeFileSync(dstWasm, wasmBytes);
}

// Strip ILVM-generated TypeScript FSMs -> zero-dependency ESM (`deploy/shared/*-fsm.mjs`)
for (const [tsRel, mjsName] of [
  ["deploy/shared/generated/episode_step_v1.ts", "episode-step-fsm.mjs"],
  ["deploy/shared/generated/cold_offload_pipeline_v1.ts", "cold-offload-fsm.mjs"],
  ["deploy/shared/generated/http_idempotency_v1.ts", "idempotency-fsm.mjs"],
  ["deploy/shared/generated/sse_stream_server_v1.ts", "sse-server-fsm.mjs"],
  ["deploy/shared/generated/outbound_http_retry_v1.ts", "outbound-http-fsm.mjs"],
  ["deploy/shared/generated/thread_wakeup_scheduler_v1.ts", "wakeup-scheduler-fsm.mjs"],
  ["deploy/shared/generated/tunnel_lifecycle_v1.ts", "tunnel-lifecycle-fsm.mjs"],
  ["deploy/shared/generated/matter_deployment_v1.ts", "matter-deployment-fsm.mjs"],
  ["deploy/shared/generated/dream_consolidation_v1.ts", "dream-consolidation-fsm.mjs"],
]) {
  const tsSrc = readFileSync(resolve(ROOT, tsRel), "utf8");
  const mjsSrc =
    `// @generated via Node stripTypeScriptTypes from ${tsRel} (ILVM zero-drift).\n` +
    stripTypeScriptTypes(tsSrc, { mode: "strip" });
  const sharedPath = resolve(ROOT, "deploy/shared", mjsName);
  if (!existsSync(sharedPath) || readFileSync(sharedPath, "utf8") !== mjsSrc) {
    writeFileSync(sharedPath, mjsSrc, "utf8");
  }
}

// Sync generic Ring 3 Host Ports + Hono HTTP Server Port + ILVM Controller & Offload FSMs from `deploy/shared/*.mjs`
for (const filename of [
  "http-port.mjs",
  "idempotency-port.mjs",
  "sse-server-port.mjs",
  "wakeup-port.mjs",
  "seekable-zstd.mjs",
  "blob-port.mjs",
  "auth-shell.mjs",
  "routes-control-plane.mjs",
  "routes-resources.mjs",
  "kernel-app.mjs",
  "episode-step-fsm.mjs",
  "cold-offload-fsm.mjs",
  "idempotency-fsm.mjs",
  "jwks-cache-fsm.mjs",
  "outbound-http-fsm.mjs",
  "sse-server-fsm.mjs",
  "wakeup-scheduler-fsm.mjs",
  "tunnel-lifecycle-fsm.mjs",
  "matter-deployment-fsm.mjs",
  "dream-consolidation-fsm.mjs",
  "controller-loop.mjs",
]) {
  const sharedSrc = readFileSync(resolve(ROOT, "deploy/shared", filename), "utf8");
  const dstFile = resolve(dstDir, filename);
  if (!existsSync(dstFile) || readFileSync(dstFile, "utf8") !== sharedSrc) {
    writeFileSync(dstFile, sharedSrc, "utf8");
  }
}

const sizeBytes = statSync(dstWasm).size;

// Emit zero-drift PostgreSQL 16+2 kernel DDL directly from Ring 1 WASM
const mod = new WebAssembly.Module(wasmBytes);
const inst = new WebAssembly.Instance(mod, {});
const { memory, openma_alloc, openma_dealloc, openma_dispatch } = inst.exports;

const enc = new TextEncoder();
const dec = new TextDecoder();
const payload = enc.encode(JSON.stringify({ op: "render_kernel_ddl", dialect: "postgres" }));
const inPtr = openma_alloc(payload.length);
new Uint8Array(memory.buffer, inPtr, payload.length).set(payload);
const packed = openma_dispatch(inPtr, payload.length);
openma_dealloc(inPtr, payload.length);

const outPtr = Number((packed >> 32n) & 0xffffffffn);
const outLen = Number(packed & 0xffffffffn);
const respJson = JSON.parse(dec.decode(new Uint8Array(memory.buffer, outPtr, outLen)));
openma_dealloc(outPtr, outLen);

if (!respJson.ok || !Array.isArray(respJson.result?.statements)) {
  throw new Error(`Failed to emit PostgreSQL DDL from openma_wasm.wasm: ${JSON.stringify(respJson)}`);
}

const migrationsDir = resolve(VERCEL_DIR, "migrations");
mkdirSync(migrationsDir, { recursive: true });
const ddlSql = [
  "-- Auto-generated from Ring 1 Rust WASM (`openma_core::schema::render_v2_kernel_ddl(Postgres)`).",
  "-- Zero foreign keys, physical surrogate `pk` isolated from all domain logic.",
  "",
  ...respJson.result.statements,
  "",
].join("\n\n");
const ddlPath = resolve(migrationsDir, "0001_v2_kernel_postgres.sql");
if (!existsSync(ddlPath) || readFileSync(ddlPath, "utf8") !== ddlSql) {
  writeFileSync(ddlPath, ddlSql, "utf8");
}

console.log(
  `OK built deploy/vercel/src/openma_wasm.wasm (${(sizeBytes / 1024).toFixed(1)} KiB) + emitted migrations/0001_v2_kernel_postgres.sql (${respJson.result.statements.length} statements).`,
);
