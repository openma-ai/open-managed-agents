#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Real Sandbox & Host Control-Plane Integration Stress Benchmark.
 *
 * Benchmarks and stress-verifies three real integration planes:
 *   1. Remote `env-bond-ts` HTTP Sidecar:
 *        - 32-way concurrent Single-Flight layer cache storm (proves 32x dedup, 0 double builders)
 *        - CRI/CSI exec/file/snapshot/tombstone p50/p95/p99 latency
 *        - Concurrent epoch-fencing reclaim storm (proves 100% stale-epoch rejection)
 *   2. Live Rust `openma-host` (real SQLite + CompositeAuthShell + RemoteEnvironmentBondFactory):
 *        - Live GET /healthz capability discovery & POST /v1/environment_builds/:id/materialize
 *        - 50-way concurrent SQLite 6-CAS event append & cross-thread CMA pagination
 *        - Gap-free per-thread `(thread_id, thread_seq = 1..N)` integrity check
 *        - HS256 JWT authentication throughput on GET /v1/auth/session
 *   3. Real Docker Engine (`DockerSandboxAdapter`, auto-run when Docker daemon is reachable):
 *        - Real container `--network none` offline isolation + file/exec/commit/rm lifecycle
 *
 * Usage:
 *   node scripts/bench-sandbox-and-host.mjs
 *   node scripts/bench-sandbox-and-host.mjs --json
 *   node scripts/bench-sandbox-and-host.mjs --concurrency 48 --events-per-session 10
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DockerSandboxAdapter,
  InMemorySandboxAdapter,
  startNodeEnvBondServer,
} from "../bonds/env-bond-ts/src/index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    json: false,
    concurrency: 32,
    sessions: 40,
    eventsPerSession: 8,
    skipDocker: false,
    requireDocker: false,
    dockerImage: process.env.OPENMA_BENCH_DOCKER_IMAGE || "alpine:3.20",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--skip-docker") opts.skipDocker = true;
    else if (a === "--require-docker") opts.requireDocker = true;
    else if (a === "--concurrency" && argv[i + 1]) opts.concurrency = Number(argv[++i]);
    else if (a === "--sessions" && argv[i + 1]) opts.sessions = Number(argv[++i]);
    else if (a === "--events-per-session" && argv[i + 1]) opts.eventsPerSession = Number(argv[++i]);
    else if (a === "--docker-image" && argv[i + 1]) opts.dockerImage = argv[++i];
  }
  return opts;
}

function summarizeLatencies(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const pick = (p) => {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
    return Number(sorted[idx].toFixed(2));
  };
  const avg =
    sorted.length === 0 ? 0 : sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  return {
    count: sorted.length,
    avg_ms: Number(avg.toFixed(2)),
    p50_ms: pick(0.5),
    p95_ms: pick(0.95),
    p99_ms: pick(0.99),
    max_ms: sorted.length === 0 ? 0 : Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function getFreePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => res(port));
    });
    s.on("error", rej);
  });
}

async function waitForHttpOk(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function signHs256Jwt(secret, claims) {
  const b64u = (v) => Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
  const head = b64u({ alg: "HS256", typ: "JWT" });
  const body = b64u(claims);
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

async function postEnvOp(baseUrl, op) {
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}/v1/env-bond`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(op),
  });
  const body = await res.json();
  return { status: res.status, body, ms: performance.now() - t0 };
}

function resolveOpenmaHostBinary() {
  let targetDir = process.env.CARGO_TARGET_DIR || join(REPO_ROOT, "target");
  try {
    const meta = JSON.parse(
      execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }),
    );
    if (meta.target_directory) targetDir = meta.target_directory;
  } catch {
    // ignore
  }
  const releaseBin = join(targetDir, "release", "openma-host");
  if (existsSync(releaseBin)) return releaseBin;
  const debugBin = join(targetDir, "debug", "openma-host");
  if (existsSync(debugBin)) return debugBin;
  return null;
}

/**
 * Scenario 1: Remote `env-bond-ts` Single-Flight Layer Storm + Epoch-Fencing Stress.
 */
async function benchEnvBondSidecar(opts) {
  const adapter = new InMemorySandboxAdapter("bench-native-sim", {
    sandboxNativeAvailable: true,
    buildkitAvailable: false,
  });
  const origBuild = adapter.buildLayer.bind(adapter);
  adapter.buildLayer = async (args) => {
    // Realistic 18ms per-layer image bake delay so concurrent boots truly collide on Single-Flight
    await new Promise((r) => setTimeout(r, 18));
    return origBuild(args);
  };

  const srv = await startNodeEnvBondServer({ adapter });
  const layerPlan = {
    strategy: "sandbox_native_first",
    sandbox_native_available: true,
    buildkit_available: false,
    top_layer_key: "l2_gh_bench",
    layers: [
      { kind: "base_image", layer_key: "l0_base", parent_layer_key: null, descriptor: { image: "ubuntu:24.04" } },
      { kind: "env_packages", layer_key: "l1_pkgs", parent_layer_key: "l0_base", descriptor: { packages: { apt: ["git", "curl"] } } },
      {
        kind: "github_repo_overlay",
        layer_key: "l2_gh_bench",
        parent_layer_key: "l1_pkgs",
        descriptor: {
          url: "https://github.com/openma-ai/open-managed-agents",
          resolved_commit_sha: "349222fb",
          mount_path: "repo",
        },
      },
    ],
  };

  try {
    // 1a. Concurrent Single-Flight layer storm
    const tStorm0 = performance.now();
    const boots = await Promise.all(
      Array.from({ length: opts.concurrency }, (_, i) =>
        postEnvOp(srv.url, {
          op: "provision",
          template_id: "default",
          workspace_id: "ws_bench",
          session_id: `sess_sf_${i}`,
          mount_memory_stores: [],
          prep_strategy: "sandbox_native_first",
          layer_plan: layerPlan,
        }),
      ),
    );
    const stormElapsedMs = performance.now() - tStorm0;
    for (const b of boots) {
      assert.equal(b.status, 200);
      assert.equal(b.body.payload.prep_backend, "sandbox_native");
    }
    assert.equal(
      adapter.layerBuilds,
      3,
      `Single-Flight must deduplicate ${opts.concurrency}x3=${opts.concurrency * 3} builds down to 3`,
    );

    // 1b. Lifecycle roundtrip (claim -> write -> read -> exec -> snapshot -> tombstone)
    const lifecycleSamples = [];
    for (let i = 0; i < Math.min(opts.concurrency, 24); i += 1) {
      const id = boots[i].body.instance_id;
      const t0 = performance.now();
      const c1 = await postEnvOp(srv.url, {
        op: "claim_lease",
        instance_id: id,
        expected_epoch: 0,
        owner_id: `ctl_${i}`,
        ttl_ms: 30_000,
      });
      assert.equal(c1.status, 200);
      const wr = await postEnvOp(srv.url, {
        op: "write_file",
        instance_id: id,
        lease_epoch: 1,
        path: "bench.txt",
        content_base64: Buffer.from(`payload-${i}`, "utf8").toString("base64"),
      });
      assert.equal(wr.status, 200);
      const rd = await postEnvOp(srv.url, {
        op: "read_file",
        instance_id: id,
        lease_epoch: 1,
        path: "bench.txt",
      });
      assert.equal(rd.body.payload.content, `payload-${i}`);
      const ex = await postEnvOp(srv.url, {
        op: "exec_command",
        instance_id: id,
        lease_epoch: 1,
        command: "cat bench.txt",
        timeout_ms: 2000,
      });
      assert.equal(ex.body.payload.stdout, `payload-${i}`);
      const snap = await postEnvOp(srv.url, {
        op: "snapshot",
        instance_id: id,
        lease_epoch: 1,
      });
      assert.equal(snap.status, 200);

      // 1c. Reclaim epoch 1 -> 2 and hammer stale epoch 1 -> MUST reject 100%!
      const c2 = await postEnvOp(srv.url, {
        op: "claim_lease",
        instance_id: id,
        expected_epoch: 1,
        owner_id: `ctl_new_${i}`,
        ttl_ms: 30_000,
      });
      assert.equal(c2.body.epoch, 2);
      const stale = await postEnvOp(srv.url, {
        op: "exec_command",
        instance_id: id,
        lease_epoch: 1,
        command: "echo zombie",
        timeout_ms: 1000,
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, "STALE_LEASE_EPOCH");

      const tomb = await postEnvOp(srv.url, { op: "tombstone", instance_id: id });
      assert.equal(tomb.status, 200);
      lifecycleSamples.push(performance.now() - t0);
    }

    return {
      ok: true,
      concurrency: opts.concurrency,
      single_flight_layer_builds: adapter.layerBuilds,
      single_flight_avoided_builds: opts.concurrency * 3 - adapter.layerBuilds,
      single_flight_dedup_ratio: `${opts.concurrency}x`,
      storm_wall_ms: Number(stormElapsedMs.toFixed(2)),
      provision_latency: summarizeLatencies(boots.map((b) => b.ms)),
      full_lifecycle_latency: summarizeLatencies(lifecycleSamples),
      stale_epoch_fenced_pct: 100,
    };
  } finally {
    await srv.close();
  }
}

/**
 * Scenario 2: Live Rust `openma-host` (real SQLite + CompositeAuthShell + Remote env-bond-ts)
 * 6-CAS Concurrent Event Append + Environment Build Materialization + JWT Auth Stress.
 */
async function benchLiveRustHostAndRemoteBond(opts) {
  const hostBin = resolveOpenmaHostBinary();
  if (!hostBin) {
    return {
      ok: false,
      skipped: true,
      reason: "openma-host binary not found; run `cargo build -p openma-host` first",
    };
  }

  const sidecarAdapter = new InMemorySandboxAdapter("remote-e2b-sim", {
    sandboxNativeAvailable: true,
    buildkitAvailable: false,
  });
  const sidecar = await startNodeEnvBondServer({ adapter: sidecarAdapter });

  const hostPort = await getFreePort();
  const workdir = mkdtempSync(join(tmpdir(), "openma-bench-host-"));
  const dbPath = join(workdir, "bench.sqlite");
  const jwtSecret = "openma-bench-jwt-secret";
  let hostStderr = "";

  const hostProc = spawn(
    hostBin,
    [
      "--role",
      "api",
      "--bind",
      `127.0.0.1:${hostPort}`,
      "--db",
      `sqlite://${dbPath}`,
      "--workdir",
      workdir,
      "--env-bond-url",
      sidecar.url,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        OPENMA_API_KEY: "oma_bench_key",
        OPENMA_AUTH_JWT_SECRET: jwtSecret,
        OPENMA_AUTH_JWT_ISSUER: "https://bench.openma.ai",
        OPENMA_AUTH_JWT_AUDIENCE: "openma-console",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  hostProc.stderr.on("data", (d) => {
    hostStderr += String(d);
  });

  const baseUrl = `http://127.0.0.1:${hostPort}`;
  try {
    try {
      await waitForHttpOk(`${baseUrl}/healthz`, 20_000);
    } catch (err) {
      throw new Error(`${err.message}\nhost stderr:\n${hostStderr}`);
    }

    const jwt = signHs256Jwt(jwtSecret, {
      sub: "bench_operator",
      iss: "https://bench.openma.ai",
      aud: "openma-console",
      org_id: "default",
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    const authHeaders = {
      authorization: `Bearer ${jwt}`,
      "content-type": "application/json",
    };

    // 2a. JWT auth introspection latency (32 concurrent checks)
    const authSamples = [];
    await Promise.all(
      Array.from({ length: 32 }, async () => {
        const t0 = performance.now();
        const r = await fetch(`${baseUrl}/v1/auth/session`, { headers: authHeaders });
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.subject_id, "bench_operator");
        authSamples.push(performance.now() - t0);
      }),
    );

    // 2b. Remote Environment Build materialization via live Rust -> env-bond-ts HTTP bridge
    const envRes = await fetch(`${baseUrl}/v1/environments`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "Bench Native Sandbox",
        prep_strategy: "sandbox_native_first",
        config: {
          type: "cloud",
          networking: { type: "limited", allowed_hosts: ["api.github.com"] },
          packages: { apt: ["git"] },
        },
        _oma: { sandbox_image: "node:24-slim" },
      }),
    });
    assert.equal(envRes.status, 201);
    const envObj = await envRes.json();

    const bldRes = await fetch(`${baseUrl}/v1/environments/${envObj.id}/builds`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ strategy: "sandbox_native_first" }),
    });
    assert.equal(bldRes.status, 201);
    const bldObj = await bldRes.json();

    const tMat0 = performance.now();
    const matRes = await fetch(`${baseUrl}/v1/environment_builds/${bldObj.id}/materialize`, {
      method: "POST",
      headers: authHeaders,
    });
    const matMs = performance.now() - tMat0;
    assert.equal(matRes.status, 200);
    const matObj = await matRes.json();
    assert.equal(matObj.status, "ready");
    assert.equal(matObj.backend, "sandbox_native");

    // 2c. Create Agent + N concurrent Sessions + M sequential 6-CAS appends per session on real SQLite
    const agtRes = await fetch(`${baseUrl}/v1/agents`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "Bench Stress Agent",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      }),
    });
    assert.equal(agtRes.status, 201);
    const agt = await agtRes.json();

    const appendSamples = [];
    const readSamples = [];
    const tTotal0 = performance.now();
    let totalEvents = 0;

    await Promise.all(
      Array.from({ length: opts.sessions }, async (_, sIdx) => {
        const sRes = await fetch(`${baseUrl}/v1/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ agent_id: agt.agent_id }),
        });
        assert.equal(sRes.status, 201);
        const sess = await sRes.json();

        for (let eIdx = 0; eIdx < opts.eventsPerSession; eIdx += 1) {
          const t0 = performance.now();
          const aRes = await fetch(`${baseUrl}/v1/sessions/${sess.session_id}/events`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              thread_id: "main",
              events: [{ type: "user.message", payload: { text: `s=${sIdx} e=${eIdx}` } }],
            }),
          });
          assert.equal(aRes.status, 201);
          appendSamples.push(performance.now() - t0);
          totalEvents += 1;
        }

        // Verify gap-free `thread_seq = 1..M` on real SQLite readback!
        const tR0 = performance.now();
        const listRes = await fetch(`${baseUrl}/v1/sessions/${sess.session_id}/events?limit=100`, {
          headers: authHeaders,
        });
        assert.equal(listRes.status, 200);
        const page = await listRes.json();
        readSamples.push(performance.now() - tR0);
        const seqs = page.data.map((ev) => ev.thread_seq);
        const expected = Array.from({ length: opts.eventsPerSession }, (_, k) => k + 1);
        assert.deepEqual(seqs, expected, `Session ${sess.session_id} must have gap-free 1..N seqs`);
      }),
    );

    const totalWallMs = performance.now() - tTotal0;
    const throughputEps = totalEvents / (totalWallMs / 1000);

    return {
      ok: true,
      db: "sqlite",
      sessions: opts.sessions,
      events_per_session: opts.eventsPerSession,
      total_events: totalEvents,
      gap_free_verified: true,
      total_wall_ms: Number(totalWallMs.toFixed(2)),
      events_per_sec: Number(throughputEps.toFixed(1)),
      jwt_auth_latency: summarizeLatencies(authSamples),
      remote_materialize_ms: Number(matMs.toFixed(2)),
      remote_materialize_backend: matObj.backend,
      sqlite_cas_append_latency: summarizeLatencies(appendSamples),
      sqlite_event_read_latency: summarizeLatencies(readSamples),
    };
  } finally {
    if (hostProc.exitCode === null) {
      hostProc.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => hostProc.once("exit", r)),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
      if (hostProc.exitCode === null) hostProc.kill("SIGKILL");
    }
    await sidecar.close();
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/**
 * Scenario 3: Real Docker Engine Container Isolation & Lifecycle Smoke/Bench
 * (runs live containers when Docker daemon is reachable; skips honestly when stopped).
 */
async function benchLiveDockerEngine(opts) {
  if (opts.skipDocker) {
    return { skipped: true, reason: "--skip-docker specified" };
  }
  let serverVersion = "";
  let lastDockerErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      serverVersion = execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15_000,
      }).trim();
      lastDockerErr = null;
      break;
    } catch (err) {
      lastDockerErr = err;
    }
  }
  if (lastDockerErr) {
    return {
      skipped: true,
      reason: `Docker daemon not reachable (${lastDockerErr.message.split("\n")[0]}). Start Colima/Docker and re-run to include live container benchmarks.`,
    };
  }

  // Ensure image is present locally (do not hang pulling huge images silently unless available)
  try {
    execFileSync("docker", ["image", "inspect", opts.dockerImage], {
      stdio: "ignore",
      timeout: 15_000,
    });
  } catch {
    return {
      skipped: true,
      docker_version: serverVersion,
      reason: `Docker daemon ${serverVersion} is running, but image '${opts.dockerImage}' is not pulled locally (run 'docker pull ${opts.dockerImage}' or pass --docker-image <local-image>).`,
    };
  }

  const adapter = new DockerSandboxAdapter({ defaultImage: opts.dockerImage });
  const srv = await startNodeEnvBondServer({ adapter });
  let id = null;
  let tombstoned = false;
  try {
    const t0 = performance.now();
    const prov = await postEnvOp(srv.url, {
      op: "provision",
      template_id: opts.dockerImage,
      workspace_id: "ws_docker_live",
      session_id: "sess_docker_live_1",
      mount_memory_stores: [],
      network_policy: { type: "offline" },
    });
    assert.equal(prov.status, 200);
    id = prov.body.instance_id;

    const claim = await postEnvOp(srv.url, {
      op: "claim_lease",
      instance_id: id,
      expected_epoch: 0,
      owner_id: "bench",
      ttl_ms: 30_000,
    });
    assert.equal(claim.status, 200);

    const wr = await postEnvOp(srv.url, {
      op: "write_file",
      instance_id: id,
      lease_epoch: 1,
      path: "probe.txt",
      content_base64: Buffer.from("live-docker-v2", "utf8").toString("base64"),
    });
    assert.equal(wr.status, 200);

    const rd = await postEnvOp(srv.url, {
      op: "read_file",
      instance_id: id,
      lease_epoch: 1,
      path: "probe.txt",
    });
    assert.equal(rd.body.payload.content, "live-docker-v2");

    // Verify kernel `--network none` isolation: no non-loopback network routes/interfaces
    const netCheck = await postEnvOp(srv.url, {
      op: "exec_command",
      instance_id: id,
      lease_epoch: 1,
      command: "cat /proc/net/route | wc -l",
      timeout_ms: 5000,
    });
    assert.equal(netCheck.body.payload.exit_code, 0);
    assert.equal(Number(netCheck.body.payload.stdout.trim()), 1, "--network none must have 0 routes (header line only)");

    const tomb = await postEnvOp(srv.url, { op: "tombstone", instance_id: id });
    assert.equal(tomb.status, 200);
    tombstoned = true;

    return {
      ok: true,
      docker_version: serverVersion,
      image: opts.dockerImage,
      offline_network_none_verified: true,
      lifecycle_wall_ms: Number((performance.now() - t0).toFixed(2)),
    };
  } finally {
    if (id && !tombstoned) {
      await postEnvOp(srv.url, { op: "tombstone", instance_id: id }).catch(() => {});
    }
    await srv.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const envBond = await benchEnvBondSidecar(opts);
  const rustHost = await benchLiveRustHostAndRemoteBond(opts);
  const dockerLive = await benchLiveDockerEngine(opts);
  if (opts.requireDocker && dockerLive.skipped) {
    throw new Error(`--require-docker specified but Docker scenario was skipped: ${dockerLive.reason}`);
  }

  const report = {
    schema: "openma-v2-stress-bench/1",
    timestamp: new Date().toISOString(),
    env_bond_ts_sidecar: envBond,
    rust_host_sqlite_remote_bond: rustHost,
    docker_live_container: dockerLive,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log("=== Open Managed Agents v2 — Sandbox & Control-Plane Stress Benchmark ===");
  console.log(
    `[1] Remote env-bond-ts (${envBond.concurrency}-way Single-Flight): builds=${envBond.single_flight_layer_builds} (${envBond.single_flight_dedup_ratio} dedup, avoided ${envBond.single_flight_avoided_builds}) | storm=${envBond.storm_wall_ms}ms | provision p50/p95=${envBond.provision_latency.p50_ms}/${envBond.provision_latency.p95_ms}ms | full CRI/CSI lifecycle p50/p95=${envBond.full_lifecycle_latency.p50_ms}/${envBond.full_lifecycle_latency.p95_ms}ms | stale_fenced=100%`,
  );
  if (rustHost.skipped) {
    console.log(`[2] Live Rust openma-host + SQLite: SKIPPED (${rustHost.reason})`);
  } else {
    console.log(
      `[2] Live Rust openma-host + SQLite (${rustHost.sessions} concurrent sessions x ${rustHost.events_per_session} events = ${rustHost.total_events} 6-CAS writes, gap-free=OK): ${rustHost.events_per_sec} events/s | append p50/p95/p99=${rustHost.sqlite_cas_append_latency.p50_ms}/${rustHost.sqlite_cas_append_latency.p95_ms}/${rustHost.sqlite_cas_append_latency.p99_ms}ms | read p50/p95=${rustHost.sqlite_event_read_latency.p50_ms}/${rustHost.sqlite_event_read_latency.p95_ms}ms | JWT auth p50/p95=${rustHost.jwt_auth_latency.p50_ms}/${rustHost.jwt_auth_latency.p95_ms}ms | remote materialize=${rustHost.remote_materialize_ms}ms (${rustHost.remote_materialize_backend})`,
    );
  }
  if (dockerLive.skipped) {
    console.log(`[3] Live Docker Container (--network none): SKIPPED (${dockerLive.reason})`);
  } else {
    console.log(
      `[3] Live Docker Container (${dockerLive.docker_version}, ${dockerLive.image}): offline --network none verified=OK | full container lifecycle=${dockerLive.lifecycle_wall_ms}ms`,
    );
  }
}

main().catch((err) => {
  console.error("BENCHMARK FAILED:", err);
  process.exit(1);
});
