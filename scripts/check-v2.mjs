#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Unified Verification & Zero-Drift Architecture Gate.
 *
 * Checks:
 *  1. Formal model checking (--fairness weak) + anti-vacuity mutation testing (--mutate) on all .ilvm specs
 *  2. Cross-ring ILVM product compose verification (untruncated) + strict-AG negative decoupling proof
 *  3. AST-level pure core check (`ilvm check crates/openma-core/src --purity-check`)
 *  4. Compiled ledger (spec/ledger.ilvm) path & zero-drift Markdown verification (spec/invariants.md)
 *  5. Byte-for-byte zero-drift check of generated Rust (kernel + outer bonds) and TypeScript ILVM cores
 *  6. Formal transitive dependency graph verification (`scripts/verify-deps.mjs`, AX-0..AX-7 + 6/6 anti-vacuity)
 *  7. Ring 1 Pure Sans-I/O source guard on crates/openma-core
 *  8. Cargo workspace tests + wasm32 checks for openma-core & openma-wasm
 *  9. Console Engine (Effect-TS + ILVM) tests, typecheck, and Vite production build
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyAllDependencyAxioms } from "./verify-deps.mjs";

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
    spec: "spec/protocols/kernel/speculative_prefetch.ilvm",
    emitArgs: ["--emit", "rust"],
    files: [
      {
        committed: "crates/openma-core/src/generated/speculative_prefetch_v1.rs",
        generatedFile: "speculative_prefetch_v1.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/thread_compaction.ilvm",
    emitArgs: ["--emit", "rust", "--adapter", "tokio", "--core-import", "openma_core::generated::thread_compaction_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/thread_compaction_v1.rs",
        generatedFile: "thread_compaction_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/thread_compaction_v1_tokio.rs",
        generatedFile: "thread_compaction_v1_tokio.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/vault_credential_rotation.ilvm",
    emitArgs: ["--emit", "rust", "--adapter", "tokio", "--core-import", "openma_core::generated::vault_credential_rotation_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/vault_credential_rotation_v1.rs",
        generatedFile: "vault_credential_rotation_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/vault_credential_rotation_v1_tokio.rs",
        generatedFile: "vault_credential_rotation_v1_tokio.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/memory_version_audit.ilvm",
    emitArgs: ["--emit", "rust", "--adapter", "tokio", "--core-import", "openma_core::generated::memory_version_audit_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/memory_version_audit_v1.rs",
        generatedFile: "memory_version_audit_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/memory_version_audit_v1_tokio.rs",
        generatedFile: "memory_version_audit_v1_tokio.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/model_stream_protocol.ilvm",
    emitArgs: ["--emit", "rust"],
    files: [
      {
        committed: "crates/openma-core/src/generated/model_stream_protocol_v1.rs",
        generatedFile: "model_stream_protocol_v1.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/event_log_tiering.ilvm",
    emitArgs: ["--emit", "rust"],
    files: [
      {
        committed: "crates/openma-core/src/generated/event_log_tiering_v1.rs",
        generatedFile: "event_log_tiering_v1.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/subagent_delegation.ilvm",
    emitArgs: ["--emit", "rust", "--adapter", "tokio", "--core-import", "openma_core::generated::subagent_delegation_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/subagent_delegation_v1.rs",
        generatedFile: "subagent_delegation_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/subagent_delegation_v1_tokio.rs",
        generatedFile: "subagent_delegation_v1_tokio.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/outcome_evaluation.ilvm",
    emitArgs: ["--emit", "rust", "--adapter", "tokio", "--core-import", "openma_core::generated::outcome_evaluation_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/outcome_evaluation_v1.rs",
        generatedFile: "outcome_evaluation_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/outcome_evaluation_v1_tokio.rs",
        generatedFile: "outcome_evaluation_v1_tokio.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/episode_step.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::episode_step_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/episode_step_v1.rs",
        generatedFile: "episode_step_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/episode_step_v1_tokio.rs",
        generatedFile: "episode_step_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/episode_step_v1.ts",
        generatedFile: "episode_step_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/thread_wakeup_scheduler.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::thread_wakeup_scheduler_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/thread_wakeup_scheduler_v1.rs",
        generatedFile: "thread_wakeup_scheduler_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/thread_wakeup_scheduler_v1_tokio.rs",
        generatedFile: "thread_wakeup_scheduler_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/thread_wakeup_scheduler_v1.ts",
        generatedFile: "thread_wakeup_scheduler_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/cold_offload_pipeline.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::cold_offload_pipeline_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/cold_offload_pipeline_v1.rs",
        generatedFile: "cold_offload_pipeline_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/cold_offload_pipeline_v1_tokio.rs",
        generatedFile: "cold_offload_pipeline_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/cold_offload_pipeline_v1.ts",
        generatedFile: "cold_offload_pipeline_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/kernel/workflow_run.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::workflow_run_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/workflow_run_v1.rs",
        generatedFile: "workflow_run_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/workflow_run_v1_tokio.rs",
        generatedFile: "workflow_run_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/workflow_run_v1.ts",
        generatedFile: "workflow_run_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/environment_build_cache.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "crate::generated::environment_build_cache_v1"],
    files: [
      {
        committed: "bonds/env-local/src/generated/environment_build_cache_v1.rs",
        generatedFile: "environment_build_cache_v1.rs",
      },
      {
        committed: "bonds/env-local/src/generated/environment_build_cache_v1_tokio.rs",
        generatedFile: "environment_build_cache_v1_tokio.rs",
      },
      {
        committed: "bonds/env-bond-ts/src/generated/environment_build_cache_v1.ts",
        generatedFile: "environment_build_cache_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/environment_bond_lease.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "crate::generated::environment_bond_lease_v1"],
    files: [
      {
        committed: "bonds/env-local/src/generated/environment_bond_lease_v1.rs",
        generatedFile: "environment_bond_lease_v1.rs",
      },
      {
        committed: "bonds/env-local/src/generated/environment_bond_lease_v1_tokio.rs",
        generatedFile: "environment_bond_lease_v1_tokio.rs",
      },
      {
        committed: "crates/openma-host/src/generated/environment_bond_lease_v1.rs",
        generatedFile: "environment_bond_lease_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/environment_bond_lease_v1_tokio.rs",
        generatedFile: "environment_bond_lease_v1_tokio.rs",
      },
      {
        committed: "bonds/env-bond-ts/src/generated/environment_bond_lease_v1.ts",
        generatedFile: "environment_bond_lease_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/sandbox_egress_gateway.ilvm",
    emitArgs: ["--emit", "rust", "--adapter", "tokio", "--core-import", "openma_core::generated::sandbox_egress_gateway_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/sandbox_egress_gateway_v1.rs",
        generatedFile: "sandbox_egress_gateway_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/sandbox_egress_gateway_v1_tokio.rs",
        generatedFile: "sandbox_egress_gateway_v1_tokio.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/worker_vault_channel.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::worker_vault_channel_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/worker_vault_channel_v1.rs",
        generatedFile: "worker_vault_channel_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/worker_vault_channel_v1_tokio.rs",
        generatedFile: "worker_vault_channel_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/worker_vault_channel_v1.ts",
        generatedFile: "worker_vault_channel_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/egress_ca_leaf_signing.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::egress_ca_leaf_signing_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/egress_ca_leaf_signing_v1.rs",
        generatedFile: "egress_ca_leaf_signing_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/egress_ca_leaf_signing_v1_tokio.rs",
        generatedFile: "egress_ca_leaf_signing_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/egress_ca_leaf_signing_v1.ts",
        generatedFile: "egress_ca_leaf_signing_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/harbor_eval_trial.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::harbor_eval_trial_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/harbor_eval_trial_v1.rs",
        generatedFile: "harbor_eval_trial_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/harbor_eval_trial_v1_tokio.rs",
        generatedFile: "harbor_eval_trial_v1_tokio.rs",
      },
      {
        committed: "bonds/harbor/src/generated/harbor_eval_trial_v1.ts",
        generatedFile: "harbor_eval_trial_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/jwks_key_cache.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::jwks_key_cache_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/jwks_key_cache_v1.rs",
        generatedFile: "jwks_key_cache_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/jwks_key_cache_v1_tokio.rs",
        generatedFile: "jwks_key_cache_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/jwks_key_cache_v1.ts",
        generatedFile: "jwks_key_cache_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/http_idempotency.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "crate::generated::http_idempotency_v1"],
    files: [
      {
        committed: "crates/openma-host/src/generated/http_idempotency_v1.rs",
        generatedFile: "http_idempotency_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/http_idempotency_v1_tokio.rs",
        generatedFile: "http_idempotency_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/http_idempotency_v1.ts",
        generatedFile: "http_idempotency_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/sse_stream_server.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "crate::generated::sse_stream_server_v1"],
    files: [
      {
        committed: "crates/openma-host/src/generated/sse_stream_server_v1.rs",
        generatedFile: "sse_stream_server_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/sse_stream_server_v1_tokio.rs",
        generatedFile: "sse_stream_server_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/sse_stream_server_v1.ts",
        generatedFile: "sse_stream_server_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/outbound_http_retry.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "crate::generated::outbound_http_retry_v1"],
    files: [
      {
        committed: "crates/openma-host/src/generated/outbound_http_retry_v1.rs",
        generatedFile: "outbound_http_retry_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/outbound_http_retry_v1_tokio.rs",
        generatedFile: "outbound_http_retry_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/outbound_http_retry_v1.ts",
        generatedFile: "outbound_http_retry_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/tunnel_lifecycle.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::tunnel_lifecycle_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/tunnel_lifecycle_v1.rs",
        generatedFile: "tunnel_lifecycle_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/tunnel_lifecycle_v1_tokio.rs",
        generatedFile: "tunnel_lifecycle_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/tunnel_lifecycle_v1.ts",
        generatedFile: "tunnel_lifecycle_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/dream_consolidation.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::dream_consolidation_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/dream_consolidation_v1.rs",
        generatedFile: "dream_consolidation_v1.rs",
      },
      {
        committed: "crates/openma-host/src/generated/dream_consolidation_v1_tokio.rs",
        generatedFile: "dream_consolidation_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/dream_consolidation_v1.ts",
        generatedFile: "dream_consolidation_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/speculative_cow_exec.ilvm",
    emitArgs: ["--emit", "rust"],
    files: [
      {
        committed: "bonds/env-local/src/generated/speculative_cow_exec_v1.rs",
        generatedFile: "speculative_cow_exec_v1.rs",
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
    spec: "spec/protocols/bonds/code_mode_durable.ilvm",
    emitArgs: ["--emit", "rust"],
    files: [
      {
        committed: "bonds/code-mode/src/generated/code_mode_durable_v1.rs",
        generatedFile: "code_mode_durable_v1.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/matter_channel_bridge.ilvm",
    emitArgs: ["--emit", "rust", "--adapter", "tokio", "--core-import", "crate::generated::matter_channel_bridge_v1"],
    files: [
      {
        committed: "bonds/matter/src/generated/matter_channel_bridge_v1.rs",
        generatedFile: "matter_channel_bridge_v1.rs",
      },
      {
        committed: "bonds/matter/src/generated/matter_channel_bridge_v1_tokio.rs",
        generatedFile: "matter_channel_bridge_v1_tokio.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/matter_deployment.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "crate::generated::matter_deployment_v1"],
    files: [
      {
        committed: "bonds/matter/src/generated/matter_deployment_v1.rs",
        generatedFile: "matter_deployment_v1.rs",
      },
      {
        committed: "bonds/matter/src/generated/matter_deployment_v1_tokio.rs",
        generatedFile: "matter_deployment_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/matter_deployment_v1.ts",
        generatedFile: "matter_deployment_v1.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/acp_session_bridge.ilvm",
    emitArgs: ["--emit", "rust", "--adapter", "tokio", "--core-import", "crate::generated::acp_session_bridge_v1"],
    files: [
      {
        committed: "bonds/acp-bridge/src/generated/acp_session_bridge_v1.rs",
        generatedFile: "acp_session_bridge_v1.rs",
      },
      {
        committed: "bonds/acp-bridge/src/generated/acp_session_bridge_v1_tokio.rs",
        generatedFile: "acp_session_bridge_v1_tokio.rs",
      },
    ],
  },
  {
    spec: "spec/protocols/bonds/acp_harness_runner.ilvm",
    emitArgs: ["--emit", "rust,ts", "--adapter", "tokio", "--core-import", "openma_core::generated::acp_harness_runner_v1"],
    files: [
      {
        committed: "crates/openma-core/src/generated/acp_harness_runner_v1.rs",
        generatedFile: "acp_harness_runner_v1.rs",
      },
      {
        committed: "bonds/acp-harness/src/generated/acp_harness_runner_v1_tokio.rs",
        generatedFile: "acp_harness_runner_v1_tokio.rs",
      },
      {
        committed: "deploy/shared/generated/acp_harness_runner_v1.ts",
        generatedFile: "acp_harness_runner_v1.ts",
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
  {
    spec: "spec/protocols/console/console_auth_session.ilvm",
    emitArgs: ["--emit", "ts", "--adapter", "effect"],
    files: [
      {
        committed: "console/engine/src/generated/console_auth_session_v1.ts",
        generatedFile: "console_auth_session_v1.ts",
      },
      {
        committed: "console/engine/src/generated/console_auth_session_v1_effect.ts",
        generatedFile: "console_auth_session_v1_effect.ts",
      },
    ],
  },
  {
    spec: "spec/protocols/console/console_resource_sync.ilvm",
    emitArgs: ["--emit", "ts", "--adapter", "effect"],
    files: [
      {
        committed: "console/engine/src/generated/console_resource_sync_v1.ts",
        generatedFile: "console_resource_sync_v1.ts",
      },
      {
        committed: "console/engine/src/generated/console_resource_sync_v1_effect.ts",
        generatedFile: "console_resource_sync_v1_effect.ts",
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

function checkPureCoreSourceBoundary() {
  console.log("\n==> Checking crates/openma-core pure Sans-I/O source guard");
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
    /\bmatter_channel_bindings\b/,
    /\bmatter_deployments\b/,
    /\bmatter_deployment_runs\b/,
  ];
  const files = walkFiles(join(ROOT, "crates/openma-core/src"), ".rs");
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(content)) {
        throw new Error(`Pure Sans-I/O / Ring 1 boundary violation in ${file}: matched forbidden ${pattern}`);
      }
    }
  }
  console.log(`OK: ${files.length} openma-core source files verified pure Sans-I/O and free of outer Bond symbols.`);
}

function checkSharedHostPortsZeroDrift() {
  console.log(
    "\n==> Checking zero-drift generic Host Ports, Hono HTTP Server Port & ILVM Controller Loop across deploy/{shared,vercel,cloudflare}",
  );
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
    const expected = readFileSync(join(ROOT, "deploy/shared", filename), "utf8");
    for (const rel of [
      `deploy/vercel/src/${filename}`,
      `deploy/cloudflare/src/${filename}`,
    ]) {
      const actual = readFileSync(join(ROOT, rel), "utf8");
      if (actual !== expected) {
        throw new Error(
          `Zero-drift mismatch for ${rel}; sync from deploy/shared/${filename} via build-wasm.mjs`,
        );
      }
      console.log(`OK zero-drift: ${rel}`);
    }
  }
  for (const [tsRel, mjsRel] of [
    [
      "bonds/env-bond-ts/src/generated/environment_build_cache_v1.ts",
      "bonds/env-bond-ts/src/generated/environment-build-cache-fsm.mjs",
    ],
    [
      "bonds/env-bond-ts/src/generated/environment_bond_lease_v1.ts",
      "bonds/env-bond-ts/src/generated/environment-bond-lease-fsm.mjs",
    ],
    [
      "bonds/harbor/src/generated/harbor_eval_trial_v1.ts",
      "bonds/harbor/src/generated/harbor-eval-trial-fsm.mjs",
    ],
    [
      "deploy/shared/generated/jwks_key_cache_v1.ts",
      "deploy/shared/jwks-cache-fsm.mjs",
    ],
    [
      "deploy/shared/generated/thread_wakeup_scheduler_v1.ts",
      "deploy/shared/wakeup-scheduler-fsm.mjs",
    ],
    [
      "deploy/shared/generated/http_idempotency_v1.ts",
      "deploy/shared/idempotency-fsm.mjs",
    ],
    [
      "deploy/shared/generated/sse_stream_server_v1.ts",
      "deploy/shared/sse-server-fsm.mjs",
    ],
    [
      "deploy/shared/generated/outbound_http_retry_v1.ts",
      "deploy/shared/outbound-http-fsm.mjs",
    ],
    [
      "deploy/shared/generated/tunnel_lifecycle_v1.ts",
      "deploy/shared/tunnel-lifecycle-fsm.mjs",
    ],
    [
      "deploy/shared/generated/matter_deployment_v1.ts",
      "deploy/shared/matter-deployment-fsm.mjs",
    ],
    [
      "deploy/shared/generated/dream_consolidation_v1.ts",
      "deploy/shared/dream-consolidation-fsm.mjs",
    ],
  ]) {
    const tsSrc = readFileSync(join(ROOT, tsRel), "utf8");
    const expected =
      `// @generated via Node stripTypeScriptTypes from ${tsRel} (ILVM zero-drift).\n` +
      stripTypeScriptTypes(tsSrc, { mode: "strip" });
    const actual = readFileSync(join(ROOT, mjsRel), "utf8");
    if (actual !== expected) {
      throw new Error(`Zero-drift mismatch for ${mjsRel}; regenerate via stripTypeScriptTypes from ${tsRel}`);
    }
    console.log(`OK zero-drift: ${mjsRel}`);
  }
}

function runComposeProof(label, specA, specB, maxStates, jointInvariant) {
  console.log(`\n==> ilvm compose [${label}] (untruncated product check)`);
  const out = execFileSync(
    "ilvm",
    [
      "compose",
      specA,
      specB,
      "--max-states",
      String(maxStates),
      "--joint-invariant",
      jointInvariant,
      "--format",
      "json",
    ],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  const report = JSON.parse(out);
  if (report.status !== "OK" || report.truncated !== false) {
    throw new Error(
      `Cross-ring compose proof '${label}' failed or truncated: status=${report.status} truncated=${report.truncated} states=${report.states_explored}`,
    );
  }
  console.log(
    `OK compose [${label}]: ${report.states_explored} product states, ${report.edges_explored} edges, truncated=false.`,
  );
}

function runStrictAgNegativeProof() {
  console.log("\n==> ilvm compose [strict-AG negative proof: sync Kernel->MCP RPC must violate AG]");
  const res = spawnSync(
    "ilvm",
    [
      "compose",
      "spec/protocols/kernel/thread_event_log.ilvm",
      "spec/protocols/bonds/mcp_bond_discovery.ilvm",
      "--link",
      "a:cas_commit_step=execute_tools_call",
      "--strict-ag",
      "--format",
      "json",
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  const report = JSON.parse(res.stdout || "{}");
  if (report.status !== "FAIL" || report.violation?.invariant_id !== "AG_ASSUMPTION_VIOLATED") {
    throw new Error(
      `Expected strict-AG negative proof to reject sync Kernel->MCP coupling with AG_ASSUMPTION_VIOLATED, got: ${res.stdout}`,
    );
  }
  console.log(
    `OK strict-AG negative proof: synchronous Kernel->MCP link rejected (${report.violation.invariant_id} in ${report.states_explored} states), formally proving EventLog decoupling.`,
  );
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

    // AST-level purity verification of Ring 1 openma-core
    run("ilvm", ["check", "crates/openma-core/src", "--purity-check"]);

    // Untruncated cross-ring ILVM product compose verification
    runComposeProof(
      "Console: ConsoleAuthSession x ConsoleSessionStream",
      "spec/protocols/console/console_auth_session.ilvm",
      "spec/protocols/console/console_session_stream.ilvm",
      50000,
      "((a.phase == SignedOut || a.phase == Expired) => !a.has_credentials) && ((b.stream == Live) => (b.auth == Authenticated))",
    );
    runComposeProof(
      "Console: ConsoleAuthSession x ConsoleResourceSync",
      "spec/protocols/console/console_auth_session.ilvm",
      "spec/protocols/console/console_resource_sync.ilvm",
      50000,
      "((a.phase == SignedOut || a.phase == Expired) => !a.has_credentials) && ((!b.auth_active) => (!b.has_snapshot && b.phase == Empty))",
    );
    runComposeProof(
      "OuterBond: SandboxEgressGateway x VaultCredentialRotation",
      "spec/protocols/bonds/sandbox_egress_gateway.ilvm",
      "spec/protocols/kernel/vault_credential_rotation.ilvm",
      120000,
      "(!a.sandbox_saw_raw_secret && !a.forwarded_to_wrong_host && !a.connected_private_ip) && (!b.plaintext_exposed && ((b.status == Revoked) => !b.dek_sealed))",
    );
    runComposeProof(
      "OuterBond: WorkerVaultChannel x SandboxEgressGateway",
      "spec/protocols/bonds/worker_vault_channel.ilvm",
      "spec/protocols/bonds/sandbox_egress_gateway.ilvm",
      260000,
      "(!a.plaintext_in_config && !a.unauth_rpc_accepted && !a.replay_accepted && !a.unsupported_limited_bypassed) && (!b.sandbox_saw_raw_secret && !b.connected_private_ip)",
    );
    runComposeProof(
      "OuterBond: WorkerVaultChannel x VaultCredentialRotation",
      "spec/protocols/bonds/worker_vault_channel.ilvm",
      "spec/protocols/kernel/vault_credential_rotation.ilvm",
      200000,
      "(!a.plaintext_in_config && ((a.phase == Revoked) => !a.vault_sealed)) && (!b.plaintext_exposed && ((b.status == Revoked) => !b.dek_sealed))",
    );
    runComposeProof(
      "OuterBond: EgressCaLeafSigning x SandboxEgressGateway",
      "spec/protocols/bonds/egress_ca_leaf_signing.ilvm",
      "spec/protocols/bonds/sandbox_egress_gateway.ilvm",
      120000,
      "(!a.ca_key_leaked_to_sandbox && !a.non_inject_leaf_signed && ((a.phase == Settled) => (!a.ca_sealed_in_vault && !a.token_hash_active))) && (!b.sandbox_saw_raw_secret && !b.connected_private_ip)",
    );
    runComposeProof(
      "OuterBond: EgressCaLeafSigning x VaultCredentialRotation",
      "spec/protocols/bonds/egress_ca_leaf_signing.ilvm",
      "spec/protocols/kernel/vault_credential_rotation.ilvm",
      100000,
      "(!a.ca_key_leaked_to_sandbox && ((a.phase == Settled) => !a.ca_sealed_in_vault)) && (!b.plaintext_exposed && ((b.status == Revoked) => !b.dek_sealed))",
    );
    runComposeProof(
      "OuterBond: SandboxEgressGateway x EnvironmentBondLease",
      "spec/protocols/bonds/sandbox_egress_gateway.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      50000,
      "(!a.sandbox_saw_raw_secret && !a.connected_private_ip) && ((b.instance_state == Tombstoned) => (b.token_state == Revoked))",
    );
    runComposeProof(
      "OuterBond: EnvironmentBuildCache x EnvironmentBondLease",
      "spec/protocols/bonds/environment_build_cache.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      120000,
      "(a.active_builders <= 1 && ((a.state == Ready) => (a.secrets_scrubbed && a.parent_ready && a.backend_used != Unselected))) && (((b.instance_state == LayersReady) => (b.prep_mode == LayeredCache && !b.ambiguous_op)) && ((b.instance_state == Tombstoned) => (b.token_state == Revoked)))",
    );
    runComposeProof(
      "OuterBond Isolation: EnvironmentBond x McpBond",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      "spec/protocols/bonds/mcp_bond_discovery.ilvm",
      120000,
      "((a.instance_state == Tombstoned) => (a.token_state == Revoked)) && ((b.call_state == InFlight) => (b.lease == Active && b.discovery == Ready)) && ((b.discovery == AuthFailed) => !b.cooldown_active)",
    );
    runComposeProof(
      "OuterBond Isolation: CodeModeDurable x EnvironmentBond",
      "spec/protocols/bonds/code_mode_durable.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      100000,
      "((a.phase == Executing || a.phase == StepInFlight) => a.lease == Held) && ((a.phase == ParkedCold) => (a.lease == Free && a.pending_step_open)) && ((b.instance_state == Tombstoned) => (b.token_state == Revoked))",
    );
    runComposeProof(
      "OuterBond: SpeculativeCowExec x EnvironmentBond",
      "spec/protocols/bonds/speculative_cow_exec.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      50000,
      "(a.spec_committed_from_draft => (a.head_phase == Committed && !a.head_mutated_overlap && !a.spec_tainted)) && ((a.head_phase == FailedAmbiguous) => (a.spec_phase != Committed && a.spec_phase != RerunCommitted)) && ((b.instance_state == Tombstoned) => (b.token_state == Revoked))",
    );
    runComposeProof(
      "Cross-Ring: Kernel ThreadEventLog x EnvironmentBond",
      "spec/protocols/kernel/thread_event_log.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      400000,
      "((a.phase == Terminated) => (a.lease == Free && a.open_calls == 0)) && ((b.token_state == Bound) => (b.instance_state == Active && b.lease_clock == Valid)) && !(a.ambiguous_pending && a.lease == Held)",
    );
    runComposeProof(
      "Cross-Ring: Kernel SubagentDelegation x EnvironmentBond",
      "spec/protocols/kernel/subagent_delegation.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      150000,
      "((a.child_phase == Running) => (a.child_shield <= a.parent_shield && a.child_depth == 1)) && !a.primary_archived && ((b.instance_state == Tombstoned) => (b.token_state == Revoked))",
    );
    runComposeProof(
      "Cross-Ring: Kernel SpeculativePrefetch x EnvironmentBond",
      "spec/protocols/kernel/speculative_prefetch.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      200000,
      "((a.slot_state == Promoted) => (a.stream_phase == Closed && a.draft_epoch == a.env_write_epoch)) && ((b.instance_state == Tombstoned) => (b.token_state == Revoked))",
    );
    runComposeProof(
      "Cross-Ring: Kernel ThreadCompaction x EnvironmentBond",
      "spec/protocols/kernel/thread_compaction.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      220000,
      "(a.base_seq <= a.settled_seq && a.mcp_window_gen == a.compactions + 1) && ((b.instance_state == Tombstoned) => (b.token_state == Revoked))",
    );
    runComposeProof(
      "Cross-Ring: Kernel VaultCredentialRotation x McpBond",
      "spec/protocols/kernel/vault_credential_rotation.ilvm",
      "spec/protocols/bonds/mcp_bond_discovery.ilvm",
      350000,
      "(!a.plaintext_exposed && ((a.status == Revoked) => !a.dek_sealed) && ((b.discovery == AuthFailed) => !b.cooldown_active) && ((b.call_state == InFlight) => (b.lease == Active && b.discovery == Ready)))",
    );
    runComposeProof(
      "Cross-Ring: Kernel MemoryVersionAudit x EnvironmentBond",
      "spec/protocols/kernel/memory_version_audit.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      200000,
      "(a.head_version == a.version_rows && a.redacted_rows <= a.version_rows && ((b.instance_state == Tombstoned) => (b.token_state == Revoked)))",
    );
    runComposeProof(
      "Cross-Ring: ModelStreamProtocol x SpeculativePrefetch",
      "spec/protocols/kernel/model_stream_protocol.ilvm",
      "spec/protocols/kernel/speculative_prefetch.ilvm",
      250000,
      "!(a.finish == TruncatedLength && a.dispatched_actions) && !(b.stream_phase == Aborted && b.slot_state == Promoted)",
    );
    runComposeProof(
      "Cross-Ring: Kernel EventLogTiering x EnvironmentBond",
      "spec/protocols/kernel/event_log_tiering.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      300000,
      "(a.hot_floor_seq <= a.archived_seq && a.archived_seq <= a.oss_uploaded_seq && ((a.tier_mode == ActiveHot) => (a.archived_seq <= a.base_seq))) && ((b.instance_state == Tombstoned) => (b.token_state == Revoked))",
    );
    runComposeProof(
      "Cross-Module: Kernel OutcomeEvaluation x SubagentDelegation",
      "spec/protocols/kernel/outcome_evaluation.ilvm",
      "spec/protocols/kernel/subagent_delegation.ilvm",
      250000,
      "(a.grader_shield == 0 && !a.workspace_mutated_by_grader && !a.double_billed && a.grader_depth <= 1 && a.ends_emitted + a.stale_aborts <= a.starts_emitted) && (b.child_shield <= b.parent_shield && b.child_depth <= 1 && !b.primary_archived)",
    );
    runComposeProof(
      "Cross-Module: Kernel EpisodeStep x ThreadWakeupScheduler",
      "spec/protocols/kernel/episode_step.ilvm",
      "spec/protocols/kernel/thread_wakeup_scheduler.ilvm",
      50000,
      "((a.phase == Settled || a.phase == Interrupted) => (a.lease == Free)) && ((b.work == ReadyImmediate || b.work == ReadyDelayed || b.work == RunningCommit) => (b.timer == ArmedLiveness || b.dispatch_in_flight)) && ((b.work == Archived) => (b.timer == Disarmed && !b.dispatch_in_flight))",
    );
    runComposeProof(
      "Cross-Module: Kernel EpisodeStep x ThreadEventLog",
      "spec/protocols/kernel/episode_step.ilvm",
      "spec/protocols/kernel/thread_event_log.ilvm",
      500000,
      "(!(a.ambiguous_pending && a.lease == Held)) && ((a.phase == Settled || a.phase == ParkedForCalls || a.phase == SuspendedForAuth || a.phase == Interrupted) => (a.lease == Free)) && ((b.phase == Terminated) => (b.lease == Free && b.open_calls == 0))",
    );
    runComposeProof(
      "Cross-Module: Kernel ColdOffloadPipeline x EventLogTiering",
      "spec/protocols/kernel/cold_offload_pipeline.ilvm",
      "spec/protocols/kernel/event_log_tiering.ilvm",
      250000,
      "((a.phase == CommittingCasAndGc || a.phase == Completed || a.watermark_advanced || a.cas_commits >= 1) => (a.uploaded_artifacts.contains(ColdSegment) && a.uploaded_artifacts.contains(ArchiveManifest))) && (a.ambiguous_pending => a.phase == NeedsHeal) && (b.hot_floor_seq <= b.archived_seq && b.archived_seq <= b.oss_uploaded_seq)",
    );
    runComposeProof(
      "Cross-Module: Kernel WorkflowRun x EpisodeStep",
      "spec/protocols/kernel/workflow_run.ilvm",
      "spec/protocols/kernel/episode_step.ilvm",
      50000,
      "(a.wakes_emitted <= 1 && ((a.status == Completed) => a.dispatched) && ((a.result_delivery != Pending) => (a.terminal_rank == 1))) && (!(b.ambiguous_pending && b.lease == Held))",
    );
    runComposeProof(
      "OuterBond: HarborEvalTrial x EnvironmentBondLease",
      "spec/protocols/bonds/harbor_eval_trial.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      50000,
      "(((a.phase == Completed || a.phase == Failed) => (a.sandbox == Released || a.sandbox == Unbound)) && ((a.phase == RunningOracle || a.phase == RunningAgent || a.phase == InterruptingAgent) => (!a.tests_uploaded && !a.reward_recorded))) && ((b.instance_state == Tombstoned) => (b.token_state == Revoked))",
    );
    runComposeProof(
      "Auth: JwksKeyCache x ConsoleAuthSession",
      "spec/protocols/bonds/jwks_key_cache.ilvm",
      "spec/protocols/console/console_auth_session.ilvm",
      50000,
      "(((a.phase == Ready || a.phase == Refreshing) => (a.has_keys && a.cache_epoch >= 1)) && ((a.phase == Fetching || a.phase == Refreshing) == a.fetch_in_flight)) && ((b.phase == SignedOut || b.phase == Expired) => (!b.has_credentials && !b.refresh_inflight))",
    );
    runComposeProof(
      "OuterBond: HttpIdempotency x ThreadEventLog",
      "spec/protocols/bonds/http_idempotency.ilvm",
      "spec/protocols/kernel/thread_event_log.ilvm",
      200000,
      "(a.side_effect_runs <= 1 && ((a.phase == AmbiguousSealed) => (a.ambiguous_recorded && !a.lock_held && !a.response_cached))) && ((b.phase == Terminated) => (b.lease == Free && b.open_calls == 0))",
    );
    runComposeProof(
      "Transport: SseStreamServer x ConsoleSessionStream",
      "spec/protocols/bonds/sse_stream_server.ilvm",
      "spec/protocols/console/console_session_stream.ilvm",
      50000,
      "(((a.phase == LiveTailing) => (a.mode == LiveTail && a.subscribed && a.backlog_loaded && !a.lag_pending)) && ((a.phase == Closed) => (a.closed_rank == 1 && !a.subscribed))) && (((b.stream == Live) => (b.auth == Authenticated && b.reconnect_epoch >= 1)) && ((b.stream == Closed) => (b.closed_rank == 1)))",
    );
    runComposeProof(
      "OuterBond: MatterChannelBridge x ThreadEventLog",
      "spec/protocols/bonds/matter_channel_bridge.ilvm",
      "spec/protocols/kernel/thread_event_log.ilvm",
      200000,
      "(a.external_calls <= 1 && ((a.phase == Settled) => (a.settled_rank == 1))) && ((b.phase == Terminated) => (b.lease == Free && b.open_calls == 0))",
    );
    runComposeProof(
      "OuterBond: AcpSessionBridge x SseStreamServer",
      "spec/protocols/bonds/acp_session_bridge.ilvm",
      "spec/protocols/bonds/sse_stream_server.ilvm",
      20000,
      "(a.active_prompts <= 1 && (a.tool_executed => a.permission_granted) && ((a.phase == Closed) => a.closed_rank == 1)) && (((b.mode == LiveTail && (b.phase == DrainingBacklog || b.phase == LiveTailing)) => b.subscribed) && (b.closed_rank <= 1))",
    );
    runComposeProof(
      "Cross-Ring: AcpSessionBridge x EpisodeStep",
      "spec/protocols/bonds/acp_session_bridge.ilvm",
      "spec/protocols/kernel/episode_step.ilvm",
      50000,
      "(a.active_prompts <= 1 && (a.tool_executed => a.permission_granted) && ((a.phase == Closed) => a.closed_rank == 1)) && ((b.phase == Settled || b.phase == ParkedForCalls || b.phase == Interrupted) => (b.lease == Free))",
    );
    runComposeProof(
      "Transport: OutboundHttpRetry x HttpIdempotency",
      "spec/protocols/bonds/outbound_http_retry.ilvm",
      "spec/protocols/bonds/http_idempotency.ilvm",
      50000,
      "(((a.idempotency == NonIdempotent) => (a.attempts_made <= 1 && a.phase != BackingOff)) && (a.terminal_rank == 1 => !a.permit_held)) && (b.side_effect_runs <= 1 && ((b.phase == AmbiguousSealed) => (b.ambiguous_recorded && !b.lock_held && !b.response_cached)))",
    );
    runComposeProof(
      "Cross-Ring: OutboundHttpRetry x ColdOffloadPipeline",
      "spec/protocols/bonds/outbound_http_retry.ilvm",
      "spec/protocols/kernel/cold_offload_pipeline.ilvm",
      50000,
      "(((a.idempotency == NonIdempotent) => (a.attempts_made <= 1 && a.phase != BackingOff)) && (a.terminal_rank == 1 => !a.permit_held)) && (((b.phase == CommittingCasAndGc || b.phase == Completed || b.watermark_advanced || b.cas_commits >= 1) => (b.uploaded_artifacts.contains(ColdSegment) && b.uploaded_artifacts.contains(ArchiveManifest))) && (b.ambiguous_pending => b.phase == NeedsHeal))",
    );
    runComposeProof(
      "OuterBond: TunnelLifecycle x SandboxEgressGateway",
      "spec/protocols/bonds/tunnel_lifecycle.ilvm",
      "spec/protocols/bonds/sandbox_egress_gateway.ilvm",
      80000,
      "(!a.plaintext_token_persisted && !a.private_key_accepted && ((a.phase == Archived) => (a.token_state == Revoked))) && (!b.sandbox_saw_raw_secret && !b.connected_private_ip)",
    );
    runComposeProof(
      "OuterBond: MatterDeployment x MatterChannelBridge",
      "spec/protocols/bonds/matter_deployment.ilvm",
      "spec/protocols/bonds/matter_channel_bridge.ilvm",
      20000,
      "(a.runs_launched <= a.runs_admitted && ((a.deploy_status == Archived) => a.archived_rank == 1)) && (b.external_calls <= 1 && ((b.phase == Settled) => b.settled_rank == 1))",
    );
    runComposeProof(
      "Cross-Ring: MatterDeployment x EpisodeStep",
      "spec/protocols/bonds/matter_deployment.ilvm",
      "spec/protocols/kernel/episode_step.ilvm",
      25000,
      "(a.runs_launched <= a.runs_admitted && ((a.run_phase == NeedsReconcile) => a.ambiguous_launch)) && ((b.phase == Settled || b.phase == ParkedForCalls || b.phase == Interrupted) => (b.lease == Free))",
    );
    runComposeProof(
      "Cross-Ring: DreamConsolidation x MemoryVersionAudit",
      "spec/protocols/bonds/dream_consolidation.ilvm",
      "spec/protocols/kernel/memory_version_audit.ilvm",
      20000,
      "(!a.redacted_leaked && a.output_writes <= 1 && (a.archived => (a.terminal_rank == 1))) && (b.head_version == b.version_rows && b.redacted_rows <= b.version_rows)",
    );
    runComposeProof(
      "Cross-Ring: DreamConsolidation x EpisodeStep",
      "spec/protocols/bonds/dream_consolidation.ilvm",
      "spec/protocols/kernel/episode_step.ilvm",
      10000,
      "(!a.redacted_leaked && a.output_writes <= 1 && ((a.exec_phase == NeedsReconcile) => a.ambiguous_write)) && ((b.phase == Settled || b.phase == ParkedForCalls || b.phase == Interrupted) => (b.lease == Free))",
    );
    runComposeProof(
      "Cross-Ring: AcpHarnessRunner x EpisodeStep",
      "spec/protocols/bonds/acp_harness_runner.ilvm",
      "spec/protocols/kernel/episode_step.ilvm",
      25000,
      "(!a.secret_baked_in_launcher && ((a.phase == Settled || a.phase == Failed) => (!a.child_alive && a.reaped_rank == 1)) && !(a.shield_denied && a.permission_allowed)) && ((b.phase == Settled || b.phase == ParkedForCalls || b.phase == Interrupted) => (b.lease == Free))",
    );
    runComposeProof(
      "OuterBond: AcpHarnessRunner x EnvironmentBondLease",
      "spec/protocols/bonds/acp_harness_runner.ilvm",
      "spec/protocols/bonds/environment_bond_lease.ilvm",
      25000,
      "(!a.secret_baked_in_launcher && ((a.phase == Settled || a.phase == Failed) => (!a.child_alive && a.reaped_rank == 1))) && ((b.instance_state == Tombstoned) => (b.token_state == Revoked))",
    );
    runStrictAgNegativeProof();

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
verifyAllDependencyAxioms();
checkPureCoreSourceBoundary();
checkSharedHostPortsZeroDrift();
if (!process.argv.includes("--boundaries-only")) {
  run("cargo", ["clippy", "--workspace", "--all-targets", "--all-features", "--", "-D", "warnings"]);
  run("cargo", ["test", "--workspace", "--all-features"]);
  run("cargo", ["check", "-p", "openma-core", "--target", "wasm32-unknown-unknown"]);
  run("cargo", [
    "check",
    "-p",
    "openma-wasm",
    "--target",
    "wasm32-unknown-unknown",
    "--no-default-features",
    "--features",
    "ddl-d1,llm-anthropic",
  ]);
  run("cargo", [
    "check",
    "-p",
    "openma-host",
    "--no-default-features",
    "--features",
    "db-sqlite,llm-anthropic",
  ]);
  run("cargo", [
    "check",
    "-p",
    "openma-host",
    "--no-default-features",
    "--features",
    "db-sqlite,llm-anthropic,bond-acp",
  ]);
  run("cargo", [
    "check",
    "-p",
    "openma-host",
    "--no-default-features",
    "--features",
    "db-sqlite,llm-anthropic,bond-acp-harness",
  ]);
  run("cargo", [
    "check",
    "-p",
    "openma-host",
    "--no-default-features",
    "--features",
    "db-postgres,llm-openai",
  ]);
  run("cargo", ["build", "-p", "openma-wasm", "--target", "wasm32-unknown-unknown"]);
  run("cargo", ["check", "-p", "openma-worker-cf", "--target", "wasm32-unknown-unknown"]);
  run("node", ["--test", "bonds/env-bond-ts/test/env-bond-ts.test.mjs"]);
  run("node", ["conformance/run-conformance.mjs"]);
  if (!existsSync(join(ROOT, "conformance/llm-oracle/node_modules"))) {
    run("pnpm", ["--dir", "conformance/llm-oracle", "install", "--frozen-lockfile"]);
  }
  run(
    "node",
    skipIlvm
      ? ["conformance/llm-oracle/run-llm-oracle.mjs", "--no-ilvm"]
      : ["conformance/llm-oracle/run-llm-oracle.mjs"],
  );
  run("pnpm", ["--dir", "console", "test"]);
  run("pnpm", ["--dir", "console", "typecheck"]);
  run("pnpm", ["--dir", "console", "build"]);
}

console.log("\nALL v2 VERIFICATION GATES PASSED.");
