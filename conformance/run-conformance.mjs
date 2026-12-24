#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Language-Agnostic Black-Box Conformance Suite.
 *
 * Exercises compiled binaries and external language Bonds strictly over wire protocols
 * (HTTP JSON + SSE + CRI/CSI Environment Bond JSON), never importing internal code:
 *
 *  Suite A: Language-Agnostic Environment Bond CRI/CSI Conformance (live `bonds/env-bond-ts`)
 *  Suite B: Live CMA v2 Control Plane + Idempotency + SSE + Cross-Language Rust Host <-> TS Sidecar
 *           + Matter Bond + Durable code_mode Cold Hibernation Conformance (`openma-host`)
 *  Suite C: 4-Dialect Kernel DDL Contract Conformance (`openma-host --emit-ddl <pg|mysql|sqlite|d1>`)
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return await res.json();
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}/healthz`);
}

async function spawnEnvBondTs() {
  const port = await getFreePort();
  const proc = spawn("node", [join(ROOT, "bonds/env-bond-ts/src/cli.mjs")], {
    cwd: ROOT,
    env: { ...process.env, ENV_BOND_PORT: String(port), ENV_BOND_PROVIDER: "conformance-ts-bridge" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = `http://127.0.0.1:${port}`;
  const health = await waitForHealth(url);
  assert.equal(health.status, "ok");
  assert.equal(health.bond, "env-bond-ts");
  return { proc, url };
}

function resolveHostBinary() {
  const binName = process.platform === "win32" ? "openma-host.exe" : "openma-host";
  // Always run incremental `cargo build` so the binary reflects the latest Rust edits (no-op <0.1s when clean).
  execFileSync("cargo", ["build", "-p", "openma-host", "--quiet"], { cwd: ROOT, stdio: "inherit" });
  const targetDir =
    process.env.CARGO_TARGET_DIR ||
    JSON.parse(
      execFileSync("cargo", ["metadata", "--format-version=1", "--no-deps"], {
        cwd: ROOT,
        encoding: "utf8",
      }),
    ).target_directory;
  return join(targetDir, "debug", binName);
}

async function spawnOpenmaHost(envBondUrl, apiKey, role = "all") {
  const bin = resolveHostBinary();
  const port = await getFreePort();
  const args = [
    "--role",
    role,
    "--db",
    "sqlite::memory:",
    "--bind",
    `127.0.0.1:${port}`,
    "--api-key",
    apiKey,
  ];
  if (envBondUrl) {
    args.push("--env-bond-url", envBondUrl);
  }
  const proc = spawn(bin, args, {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderrBuf = "";
  proc.stderr.on("data", (d) => {
    stderrBuf += d.toString("utf8");
  });
  const url = `http://127.0.0.1:${port}`;
  try {
    const health = await waitForHealth(url);
    assert.equal(health.status, "ok");
  } catch (e) {
    proc.kill("SIGKILL");
    throw new Error(`${e.message}\nopenma-host stderr:\n${stderrBuf}`);
  }
  return { proc, url };
}

async function runSuiteA_EnvBondCriConformance(envUrl) {
  console.log("==> [Conformance Suite A] Environment Bond CRI/CSI Wire Protocol (env-bond-ts)");
  const call = async (op) => {
    const res = await fetch(`${envUrl}/v1/env-bond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(op),
    });
    return { status: res.status, body: await res.json() };
  };

  const prov = await call({
    op: "provision",
    template_id: "conformance",
    workspace_id: "ws_conf",
    session_id: "sess_conf_a",
    mount_memory_stores: [],
  });
  assert.equal(prov.status, 200);
  const instanceId = prov.body.instance_id;

  const claim1 = await call({
    op: "claim_lease",
    instance_id: instanceId,
    expected_epoch: 0,
    owner_id: "conf-owner-1",
    ttl_ms: 30_000,
  });
  assert.equal(claim1.body.epoch, 1);

  const wr = await call({
    op: "write_file",
    instance_id: instanceId,
    lease_epoch: 1,
    path: "conformance.txt",
    content_base64: Buffer.from("conformance-ok", "utf8").toString("base64"),
  });
  assert.equal(wr.status, 200);

  const rd = await call({
    op: "read_file",
    instance_id: instanceId,
    lease_epoch: 1,
    path: "conformance.txt",
  });
  assert.equal(rd.body.payload.content, "conformance-ok");

  // Reclaim epoch 1 -> 2 must immediately fence out epoch 1
  const claim2 = await call({
    op: "claim_lease",
    instance_id: instanceId,
    expected_epoch: 1,
    owner_id: "conf-owner-2",
    ttl_ms: 30_000,
  });
  assert.equal(claim2.body.epoch, 2);

  const stale = await call({
    op: "read_file",
    instance_id: instanceId,
    lease_epoch: 1,
    path: "conformance.txt",
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "STALE_LEASE_EPOCH");

  // Absorbing tombstone prevents resurrection
  const tomb = await call({ op: "tombstone", instance_id: instanceId });
  assert.equal(tomb.status, 200);
  const resurrect = await call({
    op: "claim_lease",
    instance_id: instanceId,
    expected_epoch: 2,
    owner_id: "conf-owner-3",
    ttl_ms: 30_000,
  });
  assert.equal(resurrect.status, 409);
  assert.equal(resurrect.body.code, "INSTANCE_TOMBSTONED");

  console.log("  OK Suite A: CRI/CSI lifecycle, zero-grace epoch fence, and absorbing tombstone passed.");
}

async function runSuiteB_HostBlackBoxConformance(hostUrl, apiKey) {
  console.log("==> [Conformance Suite B] Black-Box CMA v2 HTTP/SSE + Rust Host <-> TS Sidecar + Matter + code_mode");
  const headers = { "content-type": "application/json", "x-api-key": apiKey };

  // 1. Auth guard (401 without key)
  const unauth = await fetch(`${hostUrl}/v1/agents`);
  assert.equal(unauth.status, 401);

  // 2. Create Agent & Session
  const agentRes = await fetch(`${hostUrl}/v1/agents`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Conformance Agent",
      provider: "local-demo",
      model: "local-demo-v2",
      harness: "default",
    }),
  });
  assert.equal(agentRes.status, 201);
  const agent = await agentRes.json();

  const sessRes = await fetch(`${hostUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ agent_id: agent.agent_id }),
  });
  assert.equal(sessRes.status, 201);
  const sess = await sessRes.json();

  // 3. Idempotent event append (replay same Idempotency-Key -> 201 identical; mismatch payload -> 409)
  const msgBody = JSON.stringify({
    events: [
      {
        type: "user.message",
        payload: { text: "Verify cross-language TS Environment Bond execution" },
      },
    ],
  });
  const e1 = await fetch(`${hostUrl}/v1/sessions/${sess.session_id}/events`, {
    method: "POST",
    headers: { ...headers, "idempotency-key": "conf-idem-1" },
    body: msgBody,
  });
  assert.equal(e1.status, 201);
  const e1Json = await e1.json();

  const e1Replay = await fetch(`${hostUrl}/v1/sessions/${sess.session_id}/events`, {
    method: "POST",
    headers: { ...headers, "idempotency-key": "conf-idem-1" },
    body: msgBody,
  });
  assert.equal(e1Replay.status, 201);
  const e1ReplayJson = await e1Replay.json();
  assert.equal(e1ReplayJson.events[0].event_id, e1Json.events[0].event_id);

  const e1Conflict = await fetch(`${hostUrl}/v1/sessions/${sess.session_id}/events`, {
    method: "POST",
    headers: { ...headers, "idempotency-key": "conf-idem-1" },
    body: JSON.stringify({
      events: [{ type: "user.message", payload: { text: "different!" } }],
    }),
  });
  assert.equal(e1Conflict.status, 409);

  // 4. Wait for EpisodeController to execute all 4 sandbox steps through live `bonds/env-bond-ts` sidecar and settle!
  const deadline = Date.now() + 10_000;
  let finalEvents = [];
  while (Date.now() < deadline) {
    const listRes = await fetch(`${hostUrl}/v1/sessions/${sess.session_id}/events`, { headers });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    finalEvents = listJson.data ?? [];
    if (finalEvents.some((ev) => ev.event_type === "agent.message")) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(
    finalEvents.some((ev) => ev.event_type === "agent.message"),
    `expected agent.message from EpisodeController using live TS Environment Bond, saw: ${finalEvents.map((e) => e.event_type).join(", ")}`,
  );
  // Verify contiguous gap-free thread_seq and ZERO physical `pk` leakage
  finalEvents.forEach((ev, idx) => {
    assert.equal(ev.thread_seq, idx + 1, "thread_seq must be strictly contiguous 1..N");
    assert.equal("pk" in ev, false, "physical surrogate pk must NEVER appear on wire DTO");
  });

  // 5. SSE stream black-box verification (receives delta replay with event_id)
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${hostUrl}/v1/sessions/${sess.session_id}/stream`, {
    headers: { "x-api-key": apiKey },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  let sseText = "";
  while (!sseText.includes("agent.message")) {
    const { value, done } = await reader.read();
    if (done) break;
    sseText += new TextDecoder().decode(value);
  }
  sseAbort.abort();
  assert.ok(sseText.includes("event: user.message"));
  assert.ok(sseText.includes("event: agent.message"));

  // 6. Matter Channel Bond inbound + dedup
  const matterPayload = {
    platform: "github",
    external_thread_id: "pr_762",
    external_msg_id: "comment_99",
    sender_id: "reviewer",
    text: "Ship Stage 4!",
  };
  const m1 = await fetch(`${hostUrl}/v1/bonds/matter/inbound`, {
    method: "POST",
    headers,
    body: JSON.stringify(matterPayload),
  }).then((r) => r.json());
  assert.ok(m1.Appended, `expected Matter Appended, got ${JSON.stringify(m1)}`);
  const m2 = await fetch(`${hostUrl}/v1/bonds/matter/inbound`, {
    method: "POST",
    headers,
    body: JSON.stringify(matterPayload),
  }).then((r) => r.json());
  assert.ok(m2.Deduplicated, `expected Matter Deduplicated, got ${JSON.stringify(m2)}`);

  // 7. Server Tool Bond SSRF shield black-box verification (metadata IP must return 403 denied!)
  const ssrfRes = await fetch(`${hostUrl}/v1/bonds/server-tools/invoke`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      tool_name: "web_fetch",
      session_id: sess.session_id,
      allowed_hosts: ["*.openma.ai"],
      input: { url: "http://169.254.169.254/latest/meta-data/" },
    }),
  });
  assert.equal(ssrfRes.status, 403);
  const ssrfBody = await ssrfRes.json();
  assert.equal(ssrfBody.status, "denied");

  console.log(
    `  OK Suite B: Auth, Idempotency (201/409), contiguous EventLog (${finalEvents.length} events, 0 pk), SSE, live Rust<->TS sandbox, Matter dedup, and ServerTool SSRF shield passed.`,
  );
}

async function runSuiteC_ApiRoleDurableCodeModeConformance(apiUrl, apiKey) {
  console.log("==> [Conformance Suite C] Microservice Control Plane (--role=api) + Durable code_mode Cold Hibernation");
  const headers = { "content-type": "application/json", "x-api-key": apiKey };

  const agent = await fetch(`${apiUrl}/v1/agents`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "CodeMode Agent",
      provider: "local-demo",
      model: "local-demo-v2",
      harness: "default",
    }),
  }).then((r) => r.json());

  const cmSess = await fetch(`${apiUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ agent_id: agent.agent_id }),
  }).then((r) => r.json());

  const script = `let step1 = call("custom::ping", {"host": "edge"})\nreturn {"pong": "$step1.pong"}`;

  const cmPark = await fetch(`${apiUrl}/v1/bonds/code-mode/runs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      session_id: cmSess.session_id,
      run_id: "conf_cm_1",
      script,
      expected_epoch: 0,
    }),
  }).then((r) => r.json());
  assert.equal(cmPark.ParkedForStep.step.call_id, "code:conf_cm_1:step:1");

  const toolResultRes = await fetch(`${apiUrl}/v1/sessions/${cmSess.session_id}/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      events: [
        {
          type: "user.custom_tool_result",
          payload: { call_id: "code:conf_cm_1:step:1", status: "ok", output: { pong: 42 } },
        },
      ],
    }),
  });
  assert.equal(toolResultRes.status, 201);
  const toolResultJson = await toolResultRes.json();
  assert.equal(toolResultJson.head.phase, "idle");
  assert.equal(toolResultJson.head.ready_kind, "immediate");

  const cmDone = await fetch(`${apiUrl}/v1/bonds/code-mode/runs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      session_id: cmSess.session_id,
      run_id: "conf_cm_1",
      script,
      expected_epoch: 1,
    }),
  }).then((r) => r.json());
  assert.equal(cmDone.Completed.replayed_steps, 1);
  assert.equal(cmDone.Completed.output.pong, 42);

  console.log("  OK Suite C: --role=api Control Plane + Durable code_mode Cold Hibernation & 0ms replay passed.");
}

function runSuiteD_FourDialectDdlConformance() {
  console.log("==> [Conformance Suite D] 4-Dialect Kernel DDL Contract (PG / MySQL / SQLite / D1)");
  const bin = resolveHostBinary();
  for (const dialect of ["postgres", "mysql", "sqlite", "d1"]) {
    const ddl = execFileSync(bin, ["--emit-ddl", dialect], { cwd: ROOT, encoding: "utf8" });
    const upper = ddl.toUpperCase();
    assert.ok(upper.includes("CREATE TABLE IF NOT EXISTS SESSION_EVENTS"), `${dialect} missing session_events`);
    assert.equal(upper.includes("FOREIGN KEY"), false, `${dialect} must contain ZERO FOREIGN KEY`);
    assert.equal(upper.includes("REFERENCES"), false, `${dialect} must contain ZERO REFERENCES`);
    if (dialect === "mysql") {
      assert.ok(ddl.includes("VARCHAR(191)"), "mysql must use VARCHAR(191)");
      assert.ok(ddl.includes("utf8mb4_bin"), "mysql must use utf8mb4_bin");
      assert.equal(
        upper.includes("CREATE INDEX IF NOT EXISTS"),
        false,
        "mysql 8.0 forbids CREATE INDEX IF NOT EXISTS (use inline INDEX inside CREATE TABLE)",
      );
    }
  }
  console.log("  OK Suite D: All 4 SQL dialects (postgres/mysql/sqlite/d1) verified zero-FK & dialect-compliant.");
}

async function main() {
  const envBond = await spawnEnvBondTs();
  let hostAll = null;
  let hostApi = null;
  try {
    await runSuiteA_EnvBondCriConformance(envBond.url);
    hostAll = await spawnOpenmaHost(envBond.url, "oma_conformance_key", "all");
    await runSuiteB_HostBlackBoxConformance(hostAll.url, "oma_conformance_key");
    hostApi = await spawnOpenmaHost(null, "oma_conformance_api_key", "api");
    await runSuiteC_ApiRoleDurableCodeModeConformance(hostApi.url, "oma_conformance_api_key");
    runSuiteD_FourDialectDdlConformance();
    console.log("\nALL BLACK-BOX CONFORMANCE SUITES (A + B + C + D) PASSED.");
  } finally {
    if (hostApi) hostApi.proc.kill("SIGKILL");
    if (hostAll) hostAll.proc.kill("SIGKILL");
    envBond.proc.kill("SIGKILL");
  }
}

await main();
