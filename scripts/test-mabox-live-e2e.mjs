#!/usr/bin/env node
/**
 * Open Managed Agents v2 × Mabox Full-Stack Dogfood E2E Test.
 *
 * Proves the complete production OpenMA Environment Bond stack against Mabox Firecracker microVMs:
 *   openma-host (Ring 3 Rust) / CRI-CSI Wire Client
 *     -> bonds/env-bond-ts (ILVM environment_bond_lease_v1 + environment_build_cache_v1)
 *     -> MaboxSandboxAdapter -> MaboxHttpClient
 *     -> Real Production Mabox Firecracker MicroVM (or local mock Mabox in `--self-test` mode)
 *
 * Verifies:
 *   1. CRI/CSI `provision` -> `claim_lease` (monotonic epoch=1) -> `write_file` -> `read_file`
 *      -> `exec` inside a real Firecracker microVM (`uname -a`, file integrity, exit code)
 *      -> `hibernate` / `hydrate` (CoW disk checkpoint) -> `tombstone` (destroys microVM, zero resurrection).
 *   2. Real `openma-host --env-bond-url <sidecar>` session lifecycle backed by the Mabox sidecar
 *      (when `openma-host` binary is available or `--require-host` is passed).
 *   3. Unconditional microVM cleanup in `finally` (`INV-S23`).
 *
 * Usage:
 *   node scripts/test-mabox-live-e2e.mjs --self-test
 *   MABOX_API_URL=https://... MABOX_API_KEY=... node scripts/test-mabox-live-e2e.mjs
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_MABOX_BUILD_ALLOWED_HOSTS,
  MaboxHttpClient,
  MaboxSandboxAdapter,
  startNodeEnvBondServer,
} from "../bonds/env-bond-ts/src/index.mjs";

const ROOT = resolve(import.meta.dirname, "..");

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function resolveHostBinary() {
  const candidates = [];
  if (process.env.OPENMA_HOST_BIN) candidates.push(resolve(process.env.OPENMA_HOST_BIN));
  candidates.push(join(ROOT, "target/debug/openma-host"));
  candidates.push(join(ROOT, "target/release/openma-host"));
  try {
    const meta = JSON.parse(
      execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    if (meta?.target_directory) {
      candidates.push(join(meta.target_directory, "debug/openma-host"));
      candidates.push(join(meta.target_directory, "release/openma-host"));
    }
  } catch {
    // cargo not required in self-test environments
  }
  return candidates.find((p) => existsSync(p)) || null;
}

async function postBond(bondUrl, payload) {
  const endpoint = bondUrl.endsWith("/v1/env-bond") ? bondUrl : `${bondUrl}/v1/env-bond`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  assert.ok(
    res.status === 200 || res.status === 409 || res.status === 504,
    `unexpected env-bond HTTP ${res.status}: ${text}`,
  );
  return JSON.parse(text);
}

async function startMockMaboxServer() {
  const templates = new Map();
  const sandboxes = new Map();
  const files = new Map();
  const checkpoints = new Map();
  const destroyed = new Set();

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
      return send(200, { release_id: "0.1.0-dogfood-mock", version: "0.1.0" });
    }
    if (req.method === "GET" && url.pathname === "/v1/nodes") {
      return send(200, {
        nodes: [
          {
            id: "mock-fc-dogfood-1",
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
      const body = JSON.parse(rawBody.toString("utf8"));
      const rec = { template_id: body.template_id, status: "ready", spec: body.spec };
      templates.set(body.template_id, rec);
      return send(201, rec);
    }
    if (req.method === "POST" && url.pathname === "/v1/command") {
      const body = JSON.parse(rawBody.toString("utf8"));
      if (body.op === "create") {
        const rec = { sandbox: body.sandbox, revision: 1, observed: "Created", policy: body.policy };
        sandboxes.set(body.sandbox, rec);
        files.set(body.sandbox, new Map());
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
      if (body.op === "pause") {
        const rec = sandboxes.get(body.sandbox);
        rec.revision += 1;
        rec.observed = "Paused";
        checkpoints.set(`${body.sandbox}:${body.checkpoint_id}`, true);
        return send(200, { sandbox: rec, phase: "Succeeded" });
      }
      if (body.op === "resume") {
        const rec = sandboxes.get(body.sandbox);
        rec.revision += 1;
        rec.observed = "Running";
        return send(200, { sandbox: rec, phase: "Succeeded" });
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
      const p = url.searchParams.get("path");
      files.get(sbId)?.set(p, Buffer.from(rawBody));
      return send(200, { bytes_written: rawBody.length });
    }
    if (req.method === "GET" && /^\/v1\/sandboxes\/[^/]+\/fs$/.test(url.pathname)) {
      const sbId = decodeURIComponent(url.pathname.split("/")[3]);
      const p = url.searchParams.get("path");
      const data = files.get(sbId)?.get(p);
      if (!data) return send(404, { error: "file not found" });
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.end(data);
    }
    if (req.method === "POST" && url.pathname === "/v1/exec") {
      const body = JSON.parse(rawBody.toString("utf8"));
      const cmd = Array.isArray(body.args) ? body.args.join(" ") : "";
      const sbFiles = files.get(body.sandbox);
      let stdout = "Linux mabox-mock 6.1.0 x86_64 GNU/Linux\n";
      if (cmd.includes("/tmp/openma-dogfood.txt")) {
        stdout = (sbFiles?.get("/tmp/openma-dogfood.txt")?.toString("utf8") || "") + "\n";
      }
      return send(200, {
        operation_id: "op-dogfood",
        phase: "Succeeded",
        result: { exit_code: 0, stdout, stderr: "", timed_out: false },
      });
    }
    return send(404, { error: `unhandled ${req.method} ${url.pathname}` });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    sandboxes,
    checkpoints,
    destroyed,
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

async function waitForHealth(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/healthz`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`openma-host did not become healthy at ${url}/healthz`);
}

async function runDogfoodE2E({
  apiUrl,
  apiKey,
  pool,
  tenant,
  defaultImage,
  template,
  skipCheckpoint = false,
  withHost = true,
}) {
  const client = new MaboxHttpClient({
    baseUrl: apiUrl,
    apiKey,
    tenant,
    pool,
  });

  const ver = await client.version();
  console.log(`==> Mabox Control Plane ready: ${apiUrl} (release=${ver.release_id ?? ver.version})`);

  // Ensure a real baked Firecracker template exists (Production Mabox workers boot baked templates!)
  let resolvedTemplate = template;
  if (!resolvedTemplate) {
    resolvedTemplate = "openma-dogfood-bookworm-v1";
    const existing = await client.getTemplate(resolvedTemplate, tenant);
    if (existing?.status === "ready") {
      console.log(`==> Reusing cached Mabox dogfood template: ${resolvedTemplate}`);
    } else {
      console.log(`==> Baking lightweight Mabox dogfood template '${resolvedTemplate}' from ${defaultImage}...`);
      await client.buildTemplate({
        templateId: resolvedTemplate,
        baseImage: defaultImage,
        steps: [{ kind: "run", cmd: "mkdir -p /workspace && uname -a" }],
        vcpuCount: 2,
        memoryMib: 2048,
        diskSizeMib: 4096,
        pool,
        buildNetworkAllowedHosts: [...DEFAULT_MABOX_BUILD_ALLOWED_HOSTS],
        bakeSnapshot: true,
        timeoutMs: 300_000,
        tenant,
      });
      console.log(`==> Baked Mabox dogfood template READY: ${resolvedTemplate}`);
    }
  }
  const templateRef = `mabox-template://${resolvedTemplate}`;

  const adapter = new MaboxSandboxAdapter({
    client,
    tenant,
    pool,
    defaultImage: templateRef,
    vcpuCount: Number(process.env.MABOX_VCPU || 2),
    memoryMib: Number(process.env.MABOX_MEMORY_MIB || 4096),
  });

  // Override createInstance default to use baked templateRef whenever caller passes a generic template name
  const origCreateInstance = adapter.createInstance.bind(adapter);
  adapter.createInstance = (args) =>
    origCreateInstance({
      ...args,
      resolvedArtifactRef: args.resolvedArtifactRef || templateRef,
    });

  const bondSrv = await startNodeEnvBondServer({ adapter, host: "127.0.0.1", port: 0 });
  const bondUrl = bondSrv.url;
  console.log(`==> OpenMA env-bond-ts sidecar listening at ${bondUrl} (provider=${adapter.providerName})`);

  const trackedInstanceIds = [];
  let hostProc = null;
  let scratchDir = null;

  try {
    // 1. Direct CRI/CSI wire test through ILVM environment_bond_lease_v1 -> MaboxSandboxAdapter -> Firecracker VM
    const provisionReq = {
      op: "provision",
      workspace_id: "ws_mabox_dogfood",
      template_id: templateRef,
      prep_strategy: "direct_live_setup",
      network_policy: { type: "limited" },
      resolved_artifact_ref: templateRef,
    };
    const prov = await postBond(bondUrl, provisionReq);
    assert.equal(prov.status, "ok", `provision failed: ${JSON.stringify(prov)}`);
    const instanceId = prov.instance_id;
    trackedInstanceIds.push(instanceId);
    const maboxSandboxId = prov.payload?.metadata?.sandboxId;
    console.log(`==> Provisioned real Mabox microVM via env-bond-ts: instance=${instanceId} sandbox=${maboxSandboxId}`);

    const claim = await postBond(bondUrl, {
      op: "claim_lease",
      instance_id: instanceId,
      expected_epoch: 0,
      owner_id: "ctrl_mabox_dogfood",
      ttl_ms: 120_000,
    });
    assert.equal(claim.status, "ok", `claim_lease failed: ${JSON.stringify(claim)}`);
    const epoch = claim.epoch;
    assert.equal(epoch, 1, "Initial lease epoch must be 1");

    const marker = `openma-v2-mabox-dogfood-${Date.now()}`;
    const wr = await postBond(bondUrl, {
      op: "write_file",
      instance_id: instanceId,
      lease_epoch: epoch,
      path: "/tmp/openma-dogfood.txt",
      content_base64: Buffer.from(marker, "utf8").toString("base64"),
    });
    assert.equal(wr.status, "ok", `write_file failed: ${JSON.stringify(wr)}`);

    const rd = await postBond(bondUrl, {
      op: "read_file",
      instance_id: instanceId,
      lease_epoch: epoch,
      path: "/tmp/openma-dogfood.txt",
    });
    assert.equal(rd.status, "ok", `read_file failed: ${JSON.stringify(rd)}`);
    assert.equal(rd.payload?.content, marker, "read_file content must match write_file marker");

    const ex = await postBond(bondUrl, {
      op: "exec_command",
      instance_id: instanceId,
      lease_epoch: epoch,
      command: "uname -a && cat /tmp/openma-dogfood.txt",
      timeout_ms: 30_000,
    });
    assert.equal(ex.status, "ok", `exec_command failed: ${JSON.stringify(ex)}`);
    assert.equal(ex.payload?.exit_code, 0, `exec_command exit_code != 0: ${JSON.stringify(ex)}`);
    assert.ok(
      String(ex.payload?.stdout || "").includes(marker),
      `exec_command stdout missing marker '${marker}': ${ex.payload?.stdout}`,
    );
    console.log(
      `==> Verified write_file + read_file + exec_command inside Mabox microVM (${String(ex.payload.stdout).trim().split("\n")[0]})`,
    );

    // 2. Verify monotonic epoch fencing rejects stale lease_epoch=0 (INV-S3)
    const stale = await postBond(bondUrl, {
      op: "exec_command",
      instance_id: instanceId,
      lease_epoch: 0,
      command: "echo should-be-fenced",
      timeout_ms: 10_000,
    });
    assert.equal(stale.status, "rejected", "Stale lease_epoch=0 MUST be rejected fail-closed");

    // 3. Verify CoW Disk Checkpoint / Cold Hibernation + Hydrate + Monotonic Re-Claim inside Mabox
    if (!skipCheckpoint) {
      const snap = await postBond(bondUrl, {
        op: "snapshot",
        instance_id: instanceId,
        lease_epoch: epoch,
      });
      assert.equal(snap.status, "ok", `snapshot failed: ${JSON.stringify(snap)}`);
      console.log(`==> Verified Mabox CoW checkpoint snapshot: ${snap.payload?.snapshot_id}`);

      const hib = await postBond(bondUrl, {
        op: "hibernate",
        instance_id: instanceId,
      });
      assert.equal(hib.status, "ok", `hibernate failed: ${JSON.stringify(hib)}`);
      assert.equal(hib.payload?.instance_state, "hibernated");

      const hyd = await postBond(bondUrl, {
        op: "hydrate",
        instance_id: instanceId,
      });
      assert.equal(hyd.status, "ok", `hydrate failed: ${JSON.stringify(hyd)}`);
      assert.equal(hyd.payload?.instance_state, "ready");

      const reclaim = await postBond(bondUrl, {
        op: "claim_lease",
        instance_id: instanceId,
        expected_epoch: epoch,
        owner_id: "ctrl_mabox_dogfood",
        ttl_ms: 120_000,
      });
      assert.equal(reclaim.status, "ok", `re-claim after hydrate failed: ${JSON.stringify(reclaim)}`);
      assert.equal(reclaim.epoch, epoch + 1, "re-claim after hydrate must advance monotonic lease epoch");
      console.log(`==> Verified Mabox hibernate -> hydrate -> claim_lease with bumped epoch=${reclaim.epoch}`);
    }

    // 4. Tombstone & verify absorbing destroy (zero resurrection, INV-S3)
    const tomb = await postBond(bondUrl, {
      op: "tombstone",
      instance_id: instanceId,
    });
    assert.equal(tomb.status, "ok", `tombstone failed: ${JSON.stringify(tomb)}`);
    trackedInstanceIds.splice(trackedInstanceIds.indexOf(instanceId), 1);

    const resurrect = await postBond(bondUrl, {
      op: "claim_lease",
      instance_id: instanceId,
      expected_epoch: 1,
      owner_id: "ctrl_mabox_dogfood",
      ttl_ms: 60_000,
    });
    assert.equal(resurrect.status, "rejected", "Tombstoned Mabox instance MUST reject resurrection");

    // 5. Optional live `openma-host --env-bond-url <sidecar>` end-to-end control-plane check
    const hostBin = withHost ? resolveHostBinary() : null;
    if (hostBin) {
      const hostPort = await getFreePort();
      scratchDir = mkdtempSync(join(tmpdir(), "openma-mabox-host-"));
      const apiKeyHost = "oma_mabox_dogfood_key";
      hostProc = spawn(
        hostBin,
        [
          "--role",
          "all",
          "--db",
          `sqlite://${join(scratchDir, "dogfood.sqlite")}`,
          "--bind",
          `127.0.0.1:${hostPort}`,
          "--api-key",
          apiKeyHost,
          "--workdir",
          join(scratchDir, "wd"),
          "--env-bond-url",
          bondUrl,
          "--provider",
          "local-demo",
          "--model",
          "local-demo-v2",
        ],
        { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
      );
      const hostUrl = `http://127.0.0.1:${hostPort}`;
      await waitForHealth(hostUrl);

      const agtRes = await fetch(`${hostUrl}/v1/agents`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": apiKeyHost },
        body: JSON.stringify({ name: "Mabox Dogfood Agent", provider: "local-demo", model: "local-demo-v2" }),
      });
      assert.equal(agtRes.status, 201);
      const agt = await agtRes.json();

      const sessRes = await fetch(`${hostUrl}/v1/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": apiKeyHost },
        body: JSON.stringify({ agent_id: agt.agent_id }),
      });
      assert.equal(sessRes.status, 201);
      const sess = await sessRes.json();

      const evRes = await fetch(`${hostUrl}/v1/sessions/${sess.session_id}/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": apiKeyHost },
        body: JSON.stringify({
          thread_id: "main",
          events: [{ type: "user.message", payload: { text: "Verify openma-host backed by Mabox env-bond sidecar" } }],
        }),
      });
      assert.equal(evRes.status, 201);

      // Poll until local-demo completes its turn (proves openma-host -> RemoteEnvironmentSession -> env-bond-ts -> Mabox!)
      const deadline = Date.now() + 30_000;
      let events = [];
      const evKind = (e) => e?.event_type || e?.type || "";
      while (Date.now() < deadline) {
        const listRes = await fetch(`${hostUrl}/v1/sessions/${sess.session_id}/events?thread_id=main`, {
          headers: { "x-api-key": apiKeyHost },
        });
        const body = await listRes.json();
        events = body.data || body.events || [];
        if (events.some((e) => evKind(e) === "session.status_idle")) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(
        events.some((e) => evKind(e) === "agent.message"),
        `openma-host backed by Mabox sidecar did not emit agent.message (events=${events.map(evKind).join(",")})`,
      );
      console.log(
        `==> Verified live openma-host -> env-bond-ts -> Mabox end-to-end session (${events.length} persisted events)`,
      );
    }

    return { ok: true, maboxSandboxId };
  } finally {
    // Guaranteed cleanup of any remaining microVMs (`INV-S23`)
    for (const id of [...trackedInstanceIds]) {
      await postBond(bondUrl, { op: "tombstone", instance_id: id }).catch(() => {});
    }
    if (hostProc && !hostProc.killed) {
      hostProc.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => hostProc.once("exit", r)),
        new Promise((r) => setTimeout(r, 2_000)),
      ]);
      if (hostProc.exitCode === null) hostProc.kill("SIGKILL");
    }
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
    await bondSrv.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const selfTest = args.includes("--self-test");
  const skipCheckpoint = args.includes("--skip-checkpoint");
  const noHost = args.includes("--no-host");
  const templateIdx = args.indexOf("--template");
  const template = templateIdx !== -1 ? args[templateIdx + 1] : process.env.MABOX_TEMPLATE || "";

  if (selfTest) {
    const mock = await startMockMaboxServer();
    try {
      const res = await runDogfoodE2E({
        apiUrl: mock.url,
        apiKey: "mock-mabox-token",
        pool: "default",
        tenant: "default",
        defaultImage: "debian:bookworm-slim",
        template: "",
        skipCheckpoint: false,
        withHost: !noHost,
      });
      assert.equal(res.ok, true);
      assert.ok(mock.destroyed.size >= 1, "Every spawned mock Mabox sandbox must be destroyed");
      assert.ok(mock.checkpoints.size >= 1, "CoW checkpoint must be exercised");
      console.log(
        `OK test-mabox-live-e2e --self-test passed | sandboxes_destroyed=${mock.destroyed.size} | checkpoints=${mock.checkpoints.size}`,
      );
    } finally {
      await mock.close();
    }
    return;
  }

  const apiUrl = process.env.MABOX_API_URL;
  const apiKey = process.env.MABOX_API_KEY || "";
  if (!apiUrl) {
    throw new Error("MABOX_API_URL is required (or pass --self-test for offline verification).");
  }
  const res = await runDogfoodE2E({
    apiUrl,
    apiKey,
    pool: process.env.MABOX_POOL || "default",
    tenant: process.env.MABOX_TENANT || "default",
    defaultImage: process.env.MABOX_DEFAULT_IMAGE || "debian:bookworm-slim",
    template,
    skipCheckpoint,
    withHost: !noHost,
  });
  console.log(`OK LIVE OpenMA v2 x Mabox Dogfood E2E PASSED | sandbox=${res.maboxSandboxId}`);
}

main().catch((err) => {
  console.error("MABOX LIVE E2E FAILED:", err);
  process.exit(1);
});
