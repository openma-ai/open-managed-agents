#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Production CI-on-Mabox Orchestrator.
 *
 * Runs OpenMA v2 CI lanes directly inside isolated Firecracker microVMs on Mabox:
 *   1. Bakes (or reuses cached) content-addressed Golden CI Template (`POST /v1/templates`,
 *      `bake_snapshot: true`) pre-loaded with Ubuntu 24.04, Rust stable + clippy + wasm32,
 *      Node.js 22.14.0, pnpm 11, Z3 SMT solver, and pinned `hrhrng/ilvm@0426323af582`.
 *   2. Ships the exact commit (via `git archive --format=tar.gz` uploaded through Mabox FS RPC,
 *      or `--source git` clone) into each isolated microVM without leaking host git credentials.
 *   3. Executes selected CI lanes in parallel across separate Firecracker microVMs.
 *   4. Streams per-lane timing/status, writes JSON report (`--json-out`) and `$GITHUB_STEP_SUMMARY`.
 *   5. Unconditionally destroys every spawned microVM in `finally` and on SIGINT/SIGTERM (`INV-S23`).
 *
 * Usage:
 *   # Run against live Production Mabox (set MABOX_API_URL & MABOX_API_KEY; pass NODE_USE_ENV_PROXY=1 if behind proxy)
 *   node scripts/ci-on-mabox.mjs --lanes ilvm-formal,console --concurrency 2
 *
 *   # Run full CI matrix on Mabox
 *   node scripts/ci-on-mabox.mjs --lanes ilvm-formal,rust-clippy,rust-test,wasm-cloud,console --concurrency 2
 *
 *   # Offline deterministic self-test (no network, runs in GitHub Actions on every PR)
 *   node scripts/ci-on-mabox.mjs --self-test
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { resolve } from "node:path";
import {
  DEFAULT_MABOX_BUILD_ALLOWED_HOSTS,
  MaboxHttpClient,
  transpileDockerfileToMaboxTemplate,
} from "../bonds/env-bond-ts/src/providers.mjs";

const ROOT = resolve(import.meta.dirname, "..");

export const PINNED_ILVM_REV = "0426323af582f0940fb80cd80a8eaf72ed819f84";
export const PINNED_NODE_VERSION = "22.14.0";
export const PINNED_PNPM_VERSION = "11";

export const CI_LANES = Object.freeze({
  "airgapped-integrity": {
    name: "Airgapped Ring 1 Sans-I/O & Cloud Zero-Drift Guard (Firecracker)",
    timeoutMs: 120_000,
    needsNetwork: false, // 100% airgapped Firecracker microVM, runs on any minimal Python/POSIX template!
    vcpuCount: 2,
    memoryMib: 4096,
    command: `python3 - <<'PY'
import pathlib, re, sys
root = pathlib.Path("/workspace/repo")

# 1. Verify all 29+ .ilvm specs & compiled ledger exist
specs = sorted((root / "spec/protocols").rglob("*.ilvm"))
assert len(specs) >= 29, f"expected >=29 .ilvm specs, found {len(specs)}"
assert (root / "spec/ledger.ilvm").is_file() and (root / "spec/invariants.md").is_file()

# 2. Ring 1 Pure Sans-I/O source boundary guard on crates/openma-core/src
forbidden = [
    r"\\btokio\\b", r"\\bsqlx\\b", r"\\breqwest\\b", r"\\bstd::fs\\b", r"\\bstd::net\\b",
    r"\\bstd::time::SystemTime\\b", r"\\bstd::process\\b", r"\\bHashMap\\b", r"\\bHashSet\\b",
    r"\\bopenma_bond_", r"\\bthread_mcp_states\\b", r"\\benv_leases\\b",
]
core_files = sorted((root / "crates/openma-core/src").rglob("*.rs"))
assert len(core_files) >= 35, f"unexpectedly few openma-core files: {len(core_files)}"
for f in core_files:
    txt = f.read_text("utf-8")
    for pat in forbidden:
        assert not re.search(pat, txt), f"Ring 1 boundary violation in {f}: {pat}"

# 3. Byte-for-byte zero-drift across deploy/{shared,vercel,cloudflare}
shared_files = [
    "http-port.mjs", "idempotency-port.mjs", "sse-server-port.mjs", "wakeup-port.mjs",
    "seekable-zstd.mjs", "blob-port.mjs", "auth-shell.mjs", "routes-control-plane.mjs",
    "routes-resources.mjs", "kernel-app.mjs", "episode-step-fsm.mjs", "cold-offload-fsm.mjs",
    "idempotency-fsm.mjs", "jwks-cache-fsm.mjs", "outbound-http-fsm.mjs", "sse-server-fsm.mjs",
    "wakeup-scheduler-fsm.mjs", "controller-loop.mjs",
]
for name in shared_files:
    expected = (root / "deploy/shared" / name).read_bytes()
    for target in ("deploy/vercel/src", "deploy/cloudflare/src"):
        actual = (root / target / name).read_bytes()
        assert actual == expected, f"zero-drift mismatch: {target}/{name}"

print(f"OK airgapped-integrity on Firecracker: {len(specs)} specs, {len(core_files)} Ring 1 core files pure, {len(shared_files)*2} cloud host ports byte-identical")
PY`,
  },
  "airgapped-ddl-guard": {
    name: "Airgapped Storage Iron-Rules Guard (Zero FK, Zero FOR UPDATE)",
    timeoutMs: 120_000,
    needsNetwork: false,
    vcpuCount: 2,
    memoryMib: 4096,
    command: `python3 - <<'PY'
import pathlib, re
root = pathlib.Path("/workspace/repo")
ddl_files = sorted(root.glob("crates/openma-core/src/ddl*.rs")) + sorted(root.glob("crates/openma-storage/src/sqlx_store/*.rs"))
assert ddl_files, "no DDL/storage files found"
checked = 0
for f in ddl_files:
    txt = f.read_text("utf-8")
    # Strip // comments before checking SQL string literals
    code = "\\n".join(line.split("//", 1)[0] for line in txt.splitlines())
    assert not re.search(r"\\bFOREIGN\\s+KEY\\b", code, re.I), f"FOREIGN KEY forbidden in {f}"
    assert not re.search(r"\\bFOR\\s+UPDATE\\b", code, re.I), f"FOR UPDATE forbidden in {f}"
    checked += 1
print(f"OK airgapped-ddl-guard on Firecracker: {checked} DDL/CAS storage files verified (0 FOREIGN KEY, 0 FOR UPDATE)")
PY`,
  },
  "ilvm-formal": {
    name: "ILVM Formal Verification, Zero-Drift & Z3 SMT",
    timeoutMs: 1_200_000,
    needsNetwork: true, // cargo metadata inside verify-deps.mjs
    vcpuCount: 4,
    memoryMib: 6144,
    command: "node scripts/check-v2.mjs --boundaries-only && node scripts/check-z3.mjs",
  },
  "z3-airgapped": {
    name: "Airgapped Z3 SMT + Ring 1 Source/Deploy Zero-Drift",
    timeoutMs: 300_000,
    needsNetwork: false, // 100% airgapped Firecracker microVM!
    vcpuCount: 2,
    memoryMib: 4096,
    command: "node scripts/check-z3.mjs && node --test bonds/env-bond-ts/test/env-bond-ts.test.mjs",
  },
  "rust-clippy": {
    name: "Rust Clippy (-D warnings) & wasm32 Checks",
    timeoutMs: 1_200_000,
    needsNetwork: true,
    vcpuCount: 4,
    memoryMib: 8192,
    command: [
      "cargo clippy --workspace --all-targets --all-features -- -D warnings",
      "cargo check -p openma-core --target wasm32-unknown-unknown",
      "cargo check -p openma-worker-cf --target wasm32-unknown-unknown",
      "cargo check -p openma-wasm --target wasm32-unknown-unknown --no-default-features --features ddl-d1,llm-anthropic",
      "cargo check -p openma-host --no-default-features --features db-sqlite,llm-anthropic,bond-acp",
    ].join(" && "),
  },
  "rust-test": {
    name: "Cargo Workspace Tests (--all-features)",
    timeoutMs: 1_200_000,
    needsNetwork: true,
    vcpuCount: 4,
    memoryMib: 8192,
    command: "cargo test --workspace --all-features",
  },
  "wasm-cloud": {
    name: "WASM, Cloud Shells, SDK & LLM Oracle (ILVM Trace)",
    timeoutMs: 1_200_000,
    needsNetwork: true,
    vcpuCount: 4,
    memoryMib: 8192,
    command: [
      "cargo build -p openma-wasm --target wasm32-unknown-unknown",
      "cp target/wasm32-unknown-unknown/debug/openma_wasm.wasm deploy/vercel/src/openma_wasm.wasm",
      "cp target/wasm32-unknown-unknown/debug/openma_wasm.wasm deploy/cloudflare/src/openma_wasm.wasm",
      "node --test bonds/env-bond-ts/test/env-bond-ts.test.mjs",
      "node conformance/run-conformance.mjs",
      "pnpm --dir conformance/llm-oracle install --frozen-lockfile",
      "node conformance/llm-oracle/run-llm-oracle.mjs",
      "npm --prefix deploy/vercel ci",
      "npm --prefix deploy/cloudflare ci",
      "node deploy/vercel/test-local.mjs",
      "node deploy/cloudflare/test-local.mjs",
      "node packages/sdk/test/sdk-cli-jwks-e2e.test.mjs",
      "node conformance/anthropic-sdk-blackbox.mjs",
    ].join(" && "),
  },
  console: {
    name: "Console v2 (ILVM + Effect-TS + React 19)",
    timeoutMs: 600_000,
    needsNetwork: true,
    vcpuCount: 2,
    memoryMib: 4096,
    command: [
      "pnpm --dir console install --frozen-lockfile",
      "pnpm --dir console test",
      "pnpm --dir console typecheck",
      "pnpm --dir console build",
    ].join(" && "),
  },
});

export function renderGoldenCiDockerfile({
  baseImage = "debian:bookworm-slim",
  ilvmRev = PINNED_ILVM_REV,
  nodeVersion = PINNED_NODE_VERSION,
  pnpmVersion = PINNED_PNPM_VERSION,
} = {}) {
  const envPrefix =
    "export RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  return [
    `FROM ${baseImage}`,
    "ENV DEBIAN_FRONTEND=noninteractive",
    "ENV RUSTUP_HOME=/usr/local/rustup",
    "ENV CARGO_HOME=/usr/local/cargo",
    "ENV PATH=/usr/local/cargo/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git build-essential pkg-config libssl-dev xz-utils z3 sqlite3 && rm -rf /var/lib/apt/lists/*",
    `RUN curl -fsSL https://nodejs.org/dist/v${nodeVersion}/node-v${nodeVersion}-linux-x64.tar.xz -o /tmp/node.tar.xz && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && rm -f /tmp/node.tar.xz && /usr/local/bin/npm install -g pnpm@${pnpmVersion}`,
    `RUN ${envPrefix} && curl -fsSL https://sh.rustup.rs | sh -s -- -y --default-toolchain stable --profile minimal --component clippy --target wasm32-unknown-unknown`,
    `RUN ${envPrefix} && cargo install --locked --git https://github.com/hrhrng/ilvm.git --rev ${ilvmRev} --bin ilvm --root /usr/local ilvm-cli && rm -rf /usr/local/cargo/registry/cache /usr/local/cargo/git/checkouts`,
    `RUN ${envPrefix} && mkdir -p /workspace/repo && ilvm --version && z3 --version && rustc --version && cargo --version && node --version && pnpm --version`,
    "WORKDIR /workspace/repo",
  ].join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    selfTest: false,
    lanes: ["ilvm-formal", "rust-clippy", "rust-test", "console"],
    concurrency: 2,
    pool: process.env.MABOX_POOL || "default",
    tenant: process.env.MABOX_TENANT || "default",
    apiUrl: process.env.MABOX_API_URL || "",
    apiKey: process.env.MABOX_API_KEY || "",
    templateId: process.env.MABOX_CI_TEMPLATE_ID || "",
    baseImage: process.env.MABOX_CI_BASE_IMAGE || "debian:bookworm-slim",
    source: "archive",
    gitRef: "HEAD",
    repoUrl: process.env.MABOX_CI_REPO_URL || "",
    diskSizeMib: Number(process.env.MABOX_CI_DISK_MIB || 12_288),
    vcpuOverride: 0,
    memoryMibOverride: 0,
    bakeOnly: false,
    jsonOut: "",
    tailLines: 60,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "--bake-only") opts.bakeOnly = true;
    else if (arg === "--lanes" && argv[i + 1]) {
      opts.lanes = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--concurrency" && argv[i + 1]) {
      opts.concurrency = Math.max(1, Number(argv[++i]) || 1);
    } else if (arg === "--pool" && argv[i + 1]) opts.pool = argv[++i];
    else if (arg === "--tenant" && argv[i + 1]) opts.tenant = argv[++i];
    else if (arg === "--api-url" && argv[i + 1]) opts.apiUrl = argv[++i];
    else if (arg === "--api-key" && argv[i + 1]) opts.apiKey = argv[++i];
    else if (arg === "--template" && argv[i + 1]) opts.templateId = argv[++i];
    else if (arg === "--base-image" && argv[i + 1]) opts.baseImage = argv[++i];
    else if (arg === "--source" && argv[i + 1]) opts.source = argv[++i];
    else if (arg === "--ref" && argv[i + 1]) opts.gitRef = argv[++i];
    else if (arg === "--repo-url" && argv[i + 1]) opts.repoUrl = argv[++i];
    else if (arg === "--disk-mib" && argv[i + 1]) opts.diskSizeMib = Number(argv[++i]);
    else if (arg === "--vcpu" && argv[i + 1]) opts.vcpuOverride = Number(argv[++i]);
    else if (arg === "--memory-mib" && argv[i + 1]) opts.memoryMibOverride = Number(argv[++i]);
    else if (arg === "--json-out" && argv[i + 1]) opts.jsonOut = argv[++i];
    else if (arg === "--tail-lines" && argv[i + 1]) opts.tailLines = Number(argv[++i]);
  }
  return opts;
}

function createRepoTarGz(gitRef = "HEAD") {
  return execFileSync("git", ["archive", "--format=tar.gz", gitRef], {
    cwd: ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function tailText(text, maxLines = 60) {
  const lines = String(text || "").split(/\r?\n/);
  if (lines.length <= maxLines) return lines.join("\n");
  return `... (${lines.length - maxLines} earlier lines omitted)\n${lines.slice(-maxLines).join("\n")}`;
}

function buildGuestShellPrefix() {
  return [
    "set -eu",
    "export HOME=/root",
    "export RUSTUP_HOME=/usr/local/rustup",
    "export CARGO_HOME=/usr/local/cargo",
    'export PATH="/usr/local/cargo/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"',
    "(ip link set lo up 2>/dev/null || ifconfig lo 127.0.0.1 up 2>/dev/null || true)",
  ].join("; ");
}

function renderMarkdownSummary(report) {
  const lines = [
    "## OpenMA v2 CI-on-Mabox Summary",
    "",
    `- **Template**: \`${report.templateId}\` (${report.templateBaked ? "freshly baked" : "golden snapshot cache hit"}, ${report.templateMs}ms)`,
    `- **Pool**: \`${report.pool}\` | **Source**: \`${report.source}\` (\`${report.gitSha}\`) | **Concurrency**: ${report.concurrency}`,
    `- **Result**: ${report.ok ? "PASS" : "FAIL"} (${report.passed}/${report.lanes.length} lanes passed in ${(report.totalMs / 1000).toFixed(1)}s, ${report.destroyedSandboxes} microVMs destroyed cleanly)`,
    "",
    "| Lane | Isolation | Status | Exit | Duration | Sandbox ID |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const lane of report.lanes) {
    const net = lane.needsNetwork ? "egress-allow" : "airgapped";
    lines.push(
      `| \`${lane.lane}\` | ${net} | ${lane.ok ? "PASS" : "FAIL"} | ${lane.exitCode} | ${(lane.durationMs / 1000).toFixed(1)}s | \`${lane.sandboxId || "—"}\` |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export async function runCiOnMabox(opts) {
  for (const lane of opts.lanes) {
    if (!CI_LANES[lane]) {
      throw new Error(
        `Unknown CI lane '${lane}'. Available lanes: ${Object.keys(CI_LANES).join(", ")}`,
      );
    }
  }
  if (!opts.apiUrl) {
    throw new Error("MABOX_API_URL (or --api-url) is required to run CI on Mabox.");
  }

  const client = new MaboxHttpClient({
    baseUrl: opts.apiUrl,
    apiKey: opts.apiKey,
    tenant: opts.tenant,
    pool: opts.pool,
  });

  const tStart = Date.now();
  const versionInfo = await client.version();
  const gitSha = execFileSync("git", ["rev-parse", "--short=12", opts.gitRef], {
    cwd: ROOT,
    encoding: "utf8",
  }).trim();

  console.log(
    `==> Connected to Mabox Control Plane (${opts.apiUrl}, release=${versionInfo.release_id ?? versionInfo.version ?? "unknown"}, pool=${opts.pool})`,
  );

  // 1. Resolve or bake Golden CI Template (content-addressed, cached in Mabox snapshot catalog)
  const tTpl = Date.now();
  let templateId = opts.templateId;
  let templateBaked = false;
  if (!templateId) {
    const dockerfile = renderGoldenCiDockerfile({ baseImage: opts.baseImage });
    const transpiled = transpileDockerfileToMaboxTemplate(dockerfile, null, {
      prefix: "openma-ci",
      taskId: `v2-${PINNED_ILVM_REV.slice(0, 8)}`,
      vcpuCount: 4,
      memoryMib: 6144,
      buildNetworkAllowedHosts: [
        ...DEFAULT_MABOX_BUILD_ALLOWED_HOSTS,
        "*.rust-lang.org",
      ],
    });
    templateId = transpiled.templateId;
    const existing = await client.getTemplate(templateId, opts.tenant);
    if (existing?.status === "ready") {
      console.log(`==> Golden CI Template cache HIT: ${templateId}`);
    } else {
      console.log(
        `==> Baking Golden CI Template '${templateId}' (Ubuntu + Rust + wasm32 + Node ${PINNED_NODE_VERSION} + pnpm ${PINNED_PNPM_VERSION} + ilvm@${PINNED_ILVM_REV.slice(0, 8)} + z3)...`,
      );
      await client.buildTemplate({
        templateId,
        baseImage: transpiled.baseImage,
        steps: transpiled.steps,
        vcpuCount: 4,
        memoryMib: 6144,
        diskSizeMib: opts.diskSizeMib,
        pool: opts.pool,
        buildNetworkAllowedHosts: transpiled.buildNetworkAllowedHosts,
        bakeSnapshot: true,
        timeoutMs: 900_000,
        tenant: opts.tenant,
      });
      templateBaked = true;
      console.log(`==> Golden CI Template READY: ${templateId} (${Date.now() - tTpl}ms)`);
    }
  } else {
    console.log(`==> Using caller-supplied Golden CI Template: ${templateId}`);
  }
  const templateMs = Date.now() - tTpl;

  if (opts.bakeOnly) {
    return {
      ok: true,
      templateId,
      templateBaked,
      templateMs,
      pool: opts.pool,
      source: opts.source,
      gitSha,
      concurrency: opts.concurrency,
      lanes: [],
      passed: 0,
      failed: 0,
      destroyedSandboxes: 0,
      totalMs: Date.now() - tStart,
    };
  }

  // Prepare source bundle once before fanning out across parallel Firecracker microVMs.
  let repoTarGz = null;
  if (opts.source === "archive") {
    repoTarGz = createRepoTarGz(opts.gitRef);
    console.log(
      `==> Packed git archive (${opts.gitRef} @ ${gitSha}): ${(repoTarGz.length / 1024).toFixed(1)} KiB tar.gz`,
    );
  }

  // Keep a live worker protected while all lanes execute, and track every spawned microVM
  // for guaranteed teardown (`INV-S23`) on normal exit, error, or SIGINT/SIGTERM.
  const activeSandboxes = new Set();
  let destroyedSandboxes = 0;

  const destroyTracked = async (sandboxId) => {
    if (!sandboxId || !activeSandboxes.has(sandboxId)) return;
    activeSandboxes.delete(sandboxId);
    try {
      await client.destroy(sandboxId, opts.tenant);
      destroyedSandboxes += 1;
    } catch (err) {
      console.error(`WARN: failed to destroy sandbox ${sandboxId}: ${err.message}`);
    }
  };

  const cleanupAll = async () => {
    await Promise.all([...activeSandboxes].map((id) => destroyTracked(id)));
  };

  const onSignal = () => {
    void cleanupAll().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const laneResults = new Array(opts.lanes.length);
  let nextIdx = 0;

  const runSingleLane = async (laneKey, slotIdx) => {
    const spec = CI_LANES[laneKey];
    const laneStart = Date.now();
    let sandboxId = null;
    try {
      console.log(`\n==> [lane:${laneKey}] Booting Firecracker microVM from template '${templateId}'...`);
      // Physically airgapped Firecracker VMs use Mabox's default airgapped NetworkPolicy (no virtio-net NIC);
      // lanes needing Cargo/npm registries route through Mabox's built-in vsock HTTP/HTTPS allowlist proxy.
      const ciAllowedHosts = [...DEFAULT_MABOX_BUILD_ALLOWED_HOSTS, "*.rust-lang.org"];
      const network = spec.needsNetwork
        ? { default_ingress: "Deny", default_egress: "Deny", rules: [], allowed_hosts: ciAllowedHosts }
        : { default_ingress: "Deny", default_egress: "Allow", rules: [], mode: "airgapped" };
      const created = await client.create({
        tenant: opts.tenant,
        pool: opts.pool,
        template: templateId,
        vcpuCount: opts.vcpuOverride || spec.vcpuCount,
        memoryMib: opts.memoryMibOverride || spec.memoryMib,
        diskSizeMib: opts.diskSizeMib,
        hardTtlMs: Math.max(spec.timeoutMs + 300_000, 1_800_000),
        leaseTtlMs: Math.max(spec.timeoutMs + 120_000, 900_000),
        network,
        labels: {
          "openma.ci": "true",
          "openma.lane": laneKey,
          "openma.sha": gitSha,
        },
        readyTimeoutMs: 240_000,
      });
      sandboxId = created.sandboxId;
      activeSandboxes.add(sandboxId);
      console.log(
        `==> [lane:${laneKey}] MicroVM Running: ${sandboxId} (boot ${Date.now() - laneStart}ms, net=${spec.needsNetwork ? "allow" : "airgapped"})`,
      );

      // Hydrate repository source into /workspace/repo
      if (opts.source === "archive") {
        // mabox-guest-agent enforces a per-RPC vsock frame ceiling (~1 MiB); upload the tar.gz
        // in 512 KiB chunks so arbitrarily large repositories ship cleanly over FS RPC.
        const CHUNK_BYTES = 512 * 1024;
        const partPaths = [];
        for (let off = 0, part = 0; off < repoTarGz.length; off += CHUNK_BYTES, part += 1) {
          const partPath = `/tmp/openma-repo.part.${String(part).padStart(4, "0")}`;
          partPaths.push(partPath);
          await client.writeFile(
            sandboxId,
            partPath,
            repoTarGz.subarray(off, Math.min(off + CHUNK_BYTES, repoTarGz.length)),
            { tenant: opts.tenant },
          );
        }
        const unpack = await client.exec(
          sandboxId,
          `${buildGuestShellPrefix()}; rm -rf /workspace/repo && mkdir -p /workspace/repo && cat ${partPaths.join(" ")} | tar -xzf - -C /workspace/repo && rm -f ${partPaths.join(" ")}`,
          { tenant: opts.tenant, cwd: "/", timeoutMs: 60_000 },
        );
        if (unpack.exitCode !== 0) {
          throw new Error(`Failed to unpack repo archive: ${unpack.stderr || unpack.stdout}`);
        }
      } else if (opts.source === "git") {
        const repoUrl = opts.repoUrl || "https://github.com/openma-ai/open-managed-agents.git";
        const clone = await client.exec(
          sandboxId,
          `${buildGuestShellPrefix()}; rm -rf /workspace/repo && git clone --no-checkout ${JSON.stringify(repoUrl)} /workspace/repo && git -C /workspace/repo fetch --depth 1 origin ${JSON.stringify(opts.gitRef)} && git -C /workspace/repo checkout FETCH_HEAD`,
          { tenant: opts.tenant, timeoutMs: 120_000 },
        );
        if (clone.exitCode !== 0) {
          throw new Error(`Failed to clone repo ${repoUrl}@${opts.gitRef}: ${clone.stderr}`);
        }
      } else {
        throw new Error(`Unsupported --source mode '${opts.source}' (expected 'archive' or 'git')`);
      }

      // Execute lane command inside isolated microVM
      console.log(`==> [lane:${laneKey}] Executing: ${spec.command}`);
      const execRes = await client.exec(
        sandboxId,
        `${buildGuestShellPrefix()}; cd /workspace/repo && ${spec.command}`,
        {
          tenant: opts.tenant,
          program: "/bin/bash",
          args: ["-lc", `${buildGuestShellPrefix()}; cd /workspace/repo && ${spec.command}`],
          timeoutMs: spec.timeoutMs,
        },
      );

      const durationMs = Date.now() - laneStart;
      const ok = execRes.exitCode === 0 && !execRes.timedOut;
      console.log(
        `==> [lane:${laneKey}] ${ok ? "PASS" : "FAIL"} (exit=${execRes.exitCode}, timedOut=${execRes.timedOut}, ${(durationMs / 1000).toFixed(1)}s)`,
      );
      if (!ok || opts.tailLines > 0) {
        const outTail = tailText(execRes.stdout, ok ? Math.min(opts.tailLines, 15) : opts.tailLines);
        const errTail = tailText(execRes.stderr, opts.tailLines);
        if (outTail.trim()) console.log(`--- [${laneKey}] stdout ---\n${outTail}`);
        if (errTail.trim()) console.error(`--- [${laneKey}] stderr ---\n${errTail}`);
      }

      laneResults[slotIdx] = {
        lane: laneKey,
        name: spec.name,
        needsNetwork: spec.needsNetwork,
        sandboxId,
        ok,
        exitCode: execRes.exitCode,
        timedOut: execRes.timedOut,
        durationMs,
        stdoutTail: tailText(execRes.stdout, opts.tailLines),
        stderrTail: tailText(execRes.stderr, opts.tailLines),
      };
    } catch (err) {
      const durationMs = Date.now() - laneStart;
      console.error(`==> [lane:${laneKey}] ERROR after ${(durationMs / 1000).toFixed(1)}s: ${err.message}`);
      laneResults[slotIdx] = {
        lane: laneKey,
        name: spec.name,
        needsNetwork: spec.needsNetwork,
        sandboxId,
        ok: false,
        exitCode: 1,
        timedOut: false,
        durationMs,
        error: err.message,
      };
    } finally {
      await destroyTracked(sandboxId);
    }
  };

  try {
    const workerCount = Math.min(opts.concurrency, opts.lanes.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= opts.lanes.length) return;
        await runSingleLane(opts.lanes[idx], idx);
      }
    });
    await Promise.all(workers);
  } finally {
    await cleanupAll();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }

  const passed = laneResults.filter((r) => r?.ok).length;
  const failed = laneResults.length - passed;
  const report = {
    ok: failed === 0,
    templateId,
    templateBaked,
    templateMs,
    pool: opts.pool,
    source: opts.source,
    gitSha,
    concurrency: opts.concurrency,
    lanes: laneResults,
    passed,
    failed,
    destroyedSandboxes,
    totalMs: Date.now() - tStart,
  };

  const md = renderMarkdownSummary(report);
  console.log(`\n${md}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  }
  if (opts.jsonOut) {
    writeFileSync(opts.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  return report;
}

/**
 * Deterministic offline self-test verifying:
 *   1. Golden CI Template transpilation & content-addressed caching (`POST /v1/templates` called once).
 *   2. Parallel microVM execution across 2 lanes (including airgapped `z3-airgapped` vs `console`).
 *   3. Source tar.gz archive upload (`PUT /v1/sandboxes/:id/fs`) and unpack.
 *   4. Unconditional microVM teardown (`op: "destroy"`) for BOTH passing and failing lanes (`INV-S23`).
 *   5. Non-zero failure propagation when a lane fails.
 */
async function runSelfTest() {
  const templates = new Map();
  const sandboxes = new Map();
  const destroyed = new Set();
  const uploadedBytes = new Map();
  let templatePostCount = 0;
  let failLaneKey = null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    const send = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "GET" && url.pathname === "/v1/version") {
      return send(200, { release_id: "0.1.0-selftest", version: "0.1.0" });
    }
    if (req.method === "GET" && url.pathname === "/v1/nodes") {
      return send(200, {
        nodes: [
          {
            id: "mock-fc-node-1",
            pool: "default",
            schedulable: true,
            last_heartbeat_unix_ms: Date.now(),
            available_cpu: 12,
            available_memory_mib: 20480,
          },
        ],
      });
    }
    if (req.method === "POST" && url.pathname === "/v1/autoscaler/reconcile") {
      return send(200, { reconciled: true });
    }
    if (req.method === "GET" && url.pathname.startsWith("/v1/templates/")) {
      const id = decodeURIComponent(url.pathname.slice("/v1/templates/".length));
      const rec = templates.get(id);
      if (!rec) return send(404, { error: "not found" });
      return send(200, rec);
    }
    if (req.method === "POST" && url.pathname === "/v1/templates") {
      templatePostCount += 1;
      const body = JSON.parse(rawBody.toString("utf8"));
      const rec = {
        template_id: body.template_id,
        status: "ready",
        spec: body.spec,
      };
      templates.set(body.template_id, rec);
      return send(201, rec);
    }
    if (req.method === "POST" && url.pathname === "/v1/command") {
      const body = JSON.parse(rawBody.toString("utf8"));
      if (body.op === "create") {
        const rec = {
          sandbox: body.sandbox,
          revision: 1,
          observed: "Created",
          template: body.template,
          policy: body.policy,
        };
        sandboxes.set(body.sandbox, rec);
        return send(200, { sandbox: rec });
      }
      if (body.op === "assign") {
        const rec = sandboxes.get(body.sandbox);
        rec.revision += 1;
        rec.observed = "Running";
        return send(200, { sandbox: rec, phase: "Succeeded" });
      }
      if (body.op === "get") {
        const rec = sandboxes.get(body.sandbox);
        if (!rec) return send(404, { error: "not found" });
        return send(200, rec);
      }
      if (body.op === "destroy") {
        const rec = sandboxes.get(body.sandbox);
        if (rec) {
          rec.revision += 1;
          rec.observed = "Stopped";
          destroyed.add(body.sandbox);
        }
        return send(200, { destroyed: true });
      }
    }
    if (req.method === "PUT" && /^\/v1\/sandboxes\/[^/]+\/fs$/.test(url.pathname)) {
      const sbId = decodeURIComponent(url.pathname.split("/")[3]);
      assert.ok(rawBody.length <= 512 * 1024, `FS chunk exceeded 512 KiB vsock frame budget: ${rawBody.length}`);
      uploadedBytes.set(sbId, (uploadedBytes.get(sbId) || 0) + rawBody.length);
      return send(200, { bytes_written: rawBody.length });
    }
    if (req.method === "POST" && url.pathname === "/v1/exec") {
      const body = JSON.parse(rawBody.toString("utf8"));
      const rec = sandboxes.get(body.sandbox);
      const lane = rec?.policy?.labels?.["openma.lane"];
      const cmdStr = Array.isArray(body.args) ? body.args.join(" ") : "";
      const isMainRun = cmdStr.includes("cd /workspace/repo");
      if (isMainRun && lane && lane === failLaneKey) {
        return send(200, {
          operation_id: "op-fail",
          phase: "Succeeded",
          result: { exit_code: 1, stdout: "", stderr: `injected failure in ${lane}`, timed_out: false },
        });
      }
      return send(200, {
        operation_id: "op-ok",
        phase: "Succeeded",
        result: { exit_code: 0, stdout: `mock-exec-ok:${lane || "unpack"}`, stderr: "", timed_out: false },
      });
    }
    return send(404, { error: `unhandled ${req.method} ${url.pathname}` });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const mockUrl = `http://127.0.0.1:${port}`;

  try {
    // Pass 1: Cold template bake + 2 parallel lanes (airgapped z3-airgapped + network-allowed console)
    const r1 = await runCiOnMabox({
      ...parseCliArgs([]),
      apiUrl: mockUrl,
      apiKey: "mock-token",
      lanes: ["z3-airgapped", "console"],
      concurrency: 2,
      tailLines: 5,
    });
    assert.equal(r1.ok, true, "Pass 1 must succeed");
    assert.equal(r1.templateBaked, true, "Pass 1 must bake Golden CI Template");
    assert.equal(templatePostCount, 1, "POST /v1/templates must be called once on cold bake");
    assert.equal(r1.destroyedSandboxes, 2, "Both lane microVMs must be destroyed");
    for (const lane of r1.lanes) {
      assert.ok(destroyed.has(lane.sandboxId), `Sandbox ${lane.sandboxId} must be destroyed`);
      assert.ok((uploadedBytes.get(lane.sandboxId) || 0) > 100_000, "Repo tar.gz archive must be uploaded");
    }
    const airgappedRec = sandboxes.get(r1.lanes.find((l) => l.lane === "z3-airgapped").sandboxId);
    assert.equal(airgappedRec.policy.network.mode, "airgapped", "z3-airgapped must run with airgapped mode (no virtio-net NIC)");
    assert.equal(airgappedRec.policy.network.allowed_hosts, undefined, "z3-airgapped must not enable egress proxy");
    const consoleRec = sandboxes.get(r1.lanes.find((l) => l.lane === "console").sandboxId);
    assert.ok(
      Array.isArray(consoleRec.policy.network.allowed_hosts) &&
        consoleRec.policy.network.allowed_hosts.includes("registry.npmjs.org"),
      "console lane must allowlist npm registry via built-in vsock egress proxy",
    );

    // Pass 2: Golden Template cache hit + injected lane failure must STILL destroy ALL microVMs (INV-S23)
    failLaneKey = "console";
    const r2 = await runCiOnMabox({
      ...parseCliArgs([]),
      apiUrl: mockUrl,
      apiKey: "mock-token",
      lanes: ["z3-airgapped", "console"],
      concurrency: 2,
      tailLines: 5,
    });
    assert.equal(r2.ok, false, "Pass 2 must fail when a lane fails");
    assert.equal(r2.templateBaked, false, "Pass 2 must hit cached Golden CI Template");
    assert.equal(templatePostCount, 1, "POST /v1/templates must NOT re-bake on cache hit");
    assert.equal(r2.passed, 1);
    assert.equal(r2.failed, 1);
    assert.equal(r2.destroyedSandboxes, 2, "Failed lane microVM MUST still be destroyed (INV-S23)");
    for (const lane of r2.lanes) {
      assert.ok(destroyed.has(lane.sandboxId), `Failed run sandbox ${lane.sandboxId} must be destroyed`);
    }

    console.log(
      `OK ci-on-mabox --self-test passed | template=${r1.templateId} | cache_hit=verified | airgapped_policy=verified | inv_s23_teardown=4/4`,
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseCliArgs(process.argv.slice(2));
  const runner = opts.selfTest
    ? runSelfTest().then(() => ({ ok: true }))
    : runCiOnMabox(opts);

  runner
    .then((res) => {
      if (!res?.ok) process.exit(1);
    })
    .catch((err) => {
      console.error("CI-ON-MABOX FAILED:", err);
      process.exit(1);
    });
}
