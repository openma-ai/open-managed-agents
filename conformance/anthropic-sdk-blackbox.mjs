#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Official `@anthropic-ai/sdk` Black-Box Drop-In Conformance Suite.
 *
 * Points the unmodified official `@anthropic-ai/sdk` client (`new Anthropic({ baseURL })`)
 * strictly over HTTP/SSE against:
 *   1. Live compiled Rust `openma-host` (`--role all --db sqlite::memory:`)
 *   2. Cloud Ring 3 Hono + WASM shell (`deploy/cloudflare/src/kernel-app.mjs` — zero-drift with Vercel)
 *
 * Verifies real SDK methods & official Anthropic Managed Agents (`anthropic-beta: managed-agents-2026-04-01`)
 * wire contracts end-to-end:
 *   - `client.models.list()`, `client.models.retrieve()`, `client.beta.models.list()`
 *   - `client.beta.skills.list()`, `retrieve()`, `delete()` (`?beta=true`, `anthropic-beta: skills-2025-10-02`)
 *   - `client.beta.files.list()`, `retrieveMetadata()`, `download()` (`accept: application/binary`), `delete()`
 *   - Official CMA `POST /v1/agents` with `model: { id, speed }` + top-level `system` / `metadata`
 *   - Official CMA `POST /v1/sessions` with `agent: { type: "agent", id, version }` + top-level `environment_id` / `vault_ids` / `title`
 *   - Official CMA `POST /v1/sessions/:id/events` with top-level `content: [{ type: "text", text }]` + `Idempotency-Key` replay
 *   - Live SSE backlog + tail streaming (`/v1/sessions/:id/events/stream?event_deltas[]=agent.message`) & `ATIF-v1.6` trajectory
 *   - `POST /v1/environments`, Single-Flight `/v1/environments/:id/builds`, `/v1/vaults` zero-echo (`INV-SEC3`),
 *     `/v1/auth/session` OIDC/JWKS diagnostics, and `Anthropic.AuthenticationError` on invalid API key.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import Anthropic from "./llm-oracle/node_modules/@anthropic-ai/sdk/index.mjs";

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

async function waitForHealth(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return await res.json();
    } catch {
      // retry until healthy
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}/healthz`);
}

function resolveHostBinary() {
  const binName = process.platform === "win32" ? "openma-host.exe" : "openma-host";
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

async function spawnRustHost(apiKey) {
  const bin = resolveHostBinary();
  const port = await getFreePort();
  const proc = spawn(
    bin,
    [
      "--role",
      "all",
      "--db",
      "sqlite::memory:",
      "--bind",
      `127.0.0.1:${port}`,
      "--api-key",
      apiKey,
    ],
    {
      cwd: ROOT,
      env: { ...process.env, OPENMA_LLM_PROVIDER: "local-demo" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderrBuf = "";
  proc.stderr.on("data", (d) => {
    stderrBuf += d.toString("utf8");
  });
  const url = `http://127.0.0.1:${port}`;
  try {
    const health = await waitForHealth(url);
    assert.equal(health.status, "ok");
  } catch (err) {
    proc.kill("SIGKILL");
    throw new Error(`${err.message}\nopenma-host stderr:\n${stderrBuf}`);
  }
  return { proc, url };
}

/**
 * Starts a local HTTP server backed by the exact Cloud Hono + WASM shell (`createKernelApp`)
 * using an in-memory storage adapter so `@anthropic-ai/sdk` exercises real HTTP sockets against
 * the cloud wire contract too.
 */
async function startCloudKernelHttpServer(apiKey) {
  const { createKernelApp } = await import(
    join(ROOT, "deploy/cloudflare/src/kernel-app.mjs")
  );
  const wasmCandidates = [
    join(ROOT, "deploy/cloudflare/src/openma_wasm.wasm"),
    join(ROOT, "target/wasm32-unknown-unknown/debug/openma_wasm.wasm"),
  ];
  let wasmPath = wasmCandidates.find((p) => existsSync(p));
  if (!wasmPath) {
    execFileSync("cargo", ["build", "-p", "openma-wasm", "--target", "wasm32-unknown-unknown", "--quiet"], {
      cwd: ROOT,
      stdio: "inherit",
    });
    const targetDir =
      process.env.CARGO_TARGET_DIR ||
      JSON.parse(
        execFileSync("cargo", ["metadata", "--format-version=1", "--no-deps"], {
          cwd: ROOT,
          encoding: "utf8",
        }),
      ).target_directory;
    wasmPath = join(targetDir, "wasm32-unknown-unknown/debug/openma_wasm.wasm");
  }
  const mod = new WebAssembly.Module(readFileSync(wasmPath));
  const inst = new WebAssembly.Instance(mod, {});
  const { memory, openma_alloc, openma_dealloc, openma_dispatch } = inst.exports;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const dispatchWasm = (req) => {
    const t0 = performance.now();
    const bytes = enc.encode(JSON.stringify(req));
    const ptr = openma_alloc(bytes.length);
    new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes);
    const packed = openma_dispatch(ptr, bytes.length);
    openma_dealloc(ptr, bytes.length);
    const outPtr = Number((packed >> 32n) & 0xffffffffn);
    const outLen = Number(packed & 0xffffffffn);
    const parsed = JSON.parse(dec.decode(new Uint8Array(memory.buffer, outPtr, outLen)));
    openma_dealloc(outPtr, outLen);
    return { parsed, elapsedMs: performance.now() - t0 };
  };

  // Minimal in-memory storage adapter matching Cloud kernel-app storage port
  const agents = new Map();
  const sessions = new Map();
  const eventsBySession = new Map();
  const bonds = new Map();
  const vaults = new Map();
  const creds = new Map();
  const skills = new Map();
  const skillVers = new Map();
  const files = new Map();
  const kvBlobs = new Map();

  const storage = {
    async createAgent(rec) {
      agents.set(rec.agent_id, rec);
      return rec;
    },
    async listAgents(ws) {
      return [...agents.values()].filter((a) => a.workspace_id === ws);
    },
    async getAgent(ws, id) {
      const a = agents.get(id);
      return a && a.workspace_id === ws ? a : null;
    },
    async createSession(rec) {
      const full = {
        workspace_id: rec.workspace_id,
        session_id: rec.session_id,
        agent_id: rec.agent_id,
        agent_version: rec.agent_version ?? 1,
        config: rec.config ?? {},
        status: "idle",
        created_at_ms: rec.now_ms,
        updated_at_ms: rec.now_ms,
      };
      sessions.set(full.session_id, full);
      return full;
    },
    async sessionExists(ws, id) {
      const s = sessions.get(id);
      return Boolean(s && s.workspace_id === ws);
    },
    async getSession(ws, id) {
      const s = sessions.get(id);
      return s && s.workspace_id === ws ? s : null;
    },
    async listSessions(ws) {
      return [...sessions.values()].filter((s) => s.workspace_id === ws);
    },
    forSession(ws, sid) {
      if (!eventsBySession.has(sid)) {
        eventsBySession.set(sid, {
          heads: new Map(),
          events: [],
        });
      }
      const bucket = eventsBySession.get(sid);
      return {
        async ensureThread(tid, now) {
          if (!bucket.heads.has(tid)) {
            bucket.heads.set(tid, {
              workspace_id: ws,
              session_id: sid,
              thread_id: tid,
              applied_seq: 0,
              base_seq: 0,
              settled_seq: 0,
              calls_settled_seq: 0,
              last_input_seq: 0,
              consumed_input_seq: 0,
              archived_seq: 0,
              archive_manifest_key: null,
              phase: "idle",
              ready_kind: "none",
              open_calls_count: 0,
              updated_at_ms: now,
            });
          }
          return bucket.heads.get(tid);
        },
        async appendUserEvents(tid, evs, now) {
          const head = await this.ensureThread(tid, now);
          const appended = [];
          for (const ev of evs) {
            head.applied_seq += 1;
            if (ev.is_user_input) head.last_input_seq = head.applied_seq;
            const rec = {
              workspace_id: ws,
              session_id: sid,
              thread_id: tid,
              thread_seq: head.applied_seq,
              event_id: ev.event_id,
              event_type: ev.event_type,
              dedupe_key: ev.dedupe_key ?? null,
              payload: ev.payload ?? {},
              created_at_ms: ev.created_at_ms ?? now,
            };
            bucket.events.push(rec);
            appended.push(rec);
          }
          head.updated_at_ms = now;
          return { head: { ...head }, events: appended };
        },
        async listSessionHeads() {
          return [...bucket.heads.values()];
        },
        async listThreadEvents(tid, afterSeq, limit) {
          return bucket.events
            .filter((e) => e.thread_id === tid && e.thread_seq > afterSeq)
            .slice(0, limit);
        },
      };
    },
    async upsertBond(b) {
      bonds.set(`${b.workspace_id}:${b.bond_id}`, b);
      return b;
    },
    async getBond(ws, id) {
      return bonds.get(`${ws}:${id}`) ?? null;
    },
    async listBonds(ws) {
      return [...bonds.values()].filter((b) => b.workspace_id === ws);
    },
    async deleteBond(ws, id) {
      return bonds.delete(`${ws}:${id}`);
    },
    async listUsageEvents() {
      return [];
    },
    async createVault(v) {
      vaults.set(v.vault_id, v);
      return v;
    },
    async vaultExists(ws, id) {
      const v = vaults.get(id);
      return Boolean(v && v.workspace_id === ws);
    },
    async listVaults(ws) {
      return [...vaults.values()].filter((v) => v.workspace_id === ws);
    },
    async upsertCredential(input) {
      const summary = {
        workspace_id: input.workspace_id,
        vault_id: input.vault_id,
        credential_id: input.credential_id,
        kind: input.kind,
        display_name: input.display_name,
        created_at_ms: input.now_ms,
        updated_at_ms: input.now_ms,
      };
      const key = `${input.vault_id}:${input.credential_id}`;
      const wasRotation = creds.has(key);
      creds.set(key, summary);
      return { summary, wasRotation };
    },
    async listCredentials(ws, vid) {
      return [...creds.values()].filter((c) => c.workspace_id === ws && c.vault_id === vid);
    },
    async putKvBlob(ws, kind, sha, content) {
      kvBlobs.set(`${ws}:${kind}:${sha}`, content);
    },
    async getKvBlob(ws, kind, sha) {
      return kvBlobs.get(`${ws}:${kind}:${sha}`) ?? null;
    },
    async upsertSkillVersion(input) {
      const prev = skills.get(input.skill_id);
      const nextVer = (prev?.latest_version ?? 0) + 1;
      const skill = {
        workspace_id: input.workspace_id,
        skill_id: input.skill_id,
        name: input.name,
        latest_version: nextVer,
        created_at_ms: prev?.created_at_ms ?? input.now_ms,
        updated_at_ms: input.now_ms,
      };
      const version = {
        workspace_id: input.workspace_id,
        skill_id: input.skill_id,
        version: nextVer,
        blob_key: input.blob_key,
        sha256: input.sha256,
        created_at_ms: input.now_ms,
      };
      skills.set(input.skill_id, skill);
      skillVers.set(`${input.skill_id}:${nextVer}`, version);
      return { skill, version };
    },
    async listSkills(ws) {
      return [...skills.values()].filter((s) => s.workspace_id === ws);
    },
    async getSkill(ws, id) {
      const s = skills.get(id);
      return s && s.workspace_id === ws ? s : null;
    },
    async deleteSkill(ws, id) {
      const s = skills.get(id);
      if (!s || s.workspace_id !== ws) return false;
      skills.delete(id);
      return true;
    },
    async createFile(rec) {
      files.set(rec.file_id, rec);
      return rec;
    },
    async listFiles(ws) {
      return [...files.values()].filter((f) => f.workspace_id === ws);
    },
    async getFile(ws, id) {
      const f = files.get(id);
      return f && f.workspace_id === ws ? f : null;
    },
    async deleteFile(ws, id) {
      const f = files.get(id);
      if (!f || f.workspace_id !== ws) return false;
      files.delete(id);
      return true;
    },
  };

  const app = createKernelApp({
    runtimeName: "cloud-conformance-hono",
    env: { OPENMA_API_KEY: apiKey },
    dispatchWasm,
    getWasmStats: () => ({ wasm_bytes: 0 }),
    getHealth: () => ({ status: "ok", runtime: "cloud-conformance-hono" }),
    getStorage: () => storage,
  });

  const port = await getFreePort();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const url = `http://127.0.0.1:${port}${req.url}`;
    const webReq = new Request(url, {
      method: req.method,
      headers: req.headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    });
    const webRes = await app.fetch(webReq);
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    const ab = await webRes.arrayBuffer();
    res.end(Buffer.from(ab));
  });

  await new Promise((resolveListen) => server.listen(port, "127.0.0.1", resolveListen));
  return { server, url: `http://127.0.0.1:${port}` };
}

async function runAnthropicSdkSuite(label, baseURL, apiKey, { verifyLiveTurn = false } = {}) {
  console.log(`\n==> [@anthropic-ai/sdk Black-Box Conformance] ${label} (${baseURL})`);

  const client = new Anthropic({
    apiKey,
    baseURL,
    maxRetries: 0,
    defaultHeaders: {
      "anthropic-beta": "managed-agents-2026-04-01",
    },
  });

  // 1. Negative Auth check: invalid key must throw official Anthropic.AuthenticationError (401)
  const badClient = new Anthropic({ apiKey: "invalid_key_999", baseURL, maxRetries: 0 });
  await assert.rejects(
    () => badClient.models.list(),
    (err) => err instanceof Anthropic.AuthenticationError && err.status === 401,
    `[${label}] invalid API key must throw Anthropic.AuthenticationError (401)`,
  );

  // 2. Official `client.models.list()`, `client.models.retrieve()`, & `client.beta.models.list()`
  const modelsPage = await client.models.list({ limit: 5 });
  assert.ok(Array.isArray(modelsPage.data) && modelsPage.data.length >= 1, `[${label}] models.list empty`);
  const sonnet = await client.models.retrieve("claude-sonnet-4-6");
  assert.equal(sonnet.id, "claude-sonnet-4-6");
  assert.equal(sonnet.type, "model");
  const betaModels = await client.beta.models.list({ limit: 3 });
  assert.ok(Array.isArray(betaModels.data) && betaModels.data.length >= 1);

  // 3. Auth session introspection with OIDC/JWKS diagnostics
  const authSession = await client.get("/v1/auth/session");
  assert.equal(authSession.authenticated, true);
  assert.equal(authSession.diagnostics?.jwks_fsm, "jwks_key_cache_v1");

  // 4. Official `client.beta.skills.*` (`anthropic-beta: skills-2025-10-02`, `?beta=true`)
  const createdSkill = await client.post("/v1/skills", {
    body: { name: "sdk-dropin-skill", content: "# Drop-in Skill\nVerified via @anthropic-ai/sdk" },
  });
  const skillId = createdSkill.skill?.skill_id || createdSkill.skill_id;
  assert.ok(skillId, `[${label}] skill_id missing`);
  const skillList = await client.beta.skills.list();
  assert.ok(skillList.data.some((s) => (s.skill_id || s.id) === skillId));
  const fetchedSkill = await client.beta.skills.retrieve(skillId);
  assert.equal(fetchedSkill.skill_id || fetchedSkill.id, skillId);
  const deletedSkill = await client.beta.skills.delete(skillId);
  assert.equal(deletedSkill.deleted, true);

  // 5. Official `client.beta.files.*` (`anthropic-beta: files-api-2025-04-14`, binary download)
  const fileText = "Hello binary download from @anthropic-ai/sdk!";
  const createdFile = await client.post("/v1/files", {
    body: { filename: "sdk-check.txt", mime_type: "text/plain; charset=utf-8", content: fileText },
  });
  const fileId = createdFile.file_id || createdFile.id;
  assert.ok(fileId, `[${label}] file_id missing`);
  const filesList = await client.beta.files.list();
  assert.ok(filesList.data.some((f) => (f.file_id || f.id) === fileId));
  const fileMeta = await client.beta.files.retrieveMetadata(fileId);
  assert.equal(fileMeta.filename, "sdk-check.txt");
  const dlResp = await client.beta.files.download(fileId);
  assert.equal(await dlResp.text(), fileText);
  const delFile = await client.beta.files.delete(fileId);
  assert.equal(delFile.deleted, true);

  // 6. Managed Agents Environments + Single-Flight `environment_build`
  const env = await client.post("/v1/environments", {
    body: {
      name: "sdk-cma-env",
      prep_strategy: "snapshot_first",
      config: { type: "cloud", networking: { type: "unrestricted" }, packages: { pip: ["pytest"] } },
    },
  });
  assert.ok(env.id.startsWith("env_"));
  const b1 = await client.post(`/v1/environments/${env.id}/builds`, {
    body: { strategy: "snapshot_first", artifact_ref: "local://sdk-snap-1" },
  });
  const b2 = await client.post(`/v1/environments/${env.id}/builds`, {
    body: { strategy: "snapshot_first" },
  });
  assert.equal(b2.id, b1.id, `[${label}] Single-Flight build dedup failed`);
  assert.equal(b2.single_flight_deduped, true);

  // 7. Managed Agents Vaults & zero-echo AES-256-GCM credentials (`INV-SEC3`)
  const vault = await client.post("/v1/vaults", { body: { name: "sdk-vault" } });
  const rawSecret = "sk-ant-super-secret-zero-echo-test-value";
  const cred = await client.post(`/v1/vaults/${vault.vault_id}/credentials`, {
    body: { kind: "bearer", display_name: "sdk-token", secret: { token: rawSecret } },
  });
  assert.ok(cred.credential_id);
  assert.ok(!JSON.stringify(cred).includes(rawSecret), `[${label}] secret leaked in credential response!`);
  const credList = await client.get(`/v1/vaults/${vault.vault_id}/credentials`);
  assert.ok(!JSON.stringify(credList).includes(rawSecret), `[${label}] secret leaked in credential list!`);

  // 8. Official CMA Agent (`model` as object + top-level `system` / `metadata`, NO `provider` required!)
  const agent = await client.post("/v1/agents", {
    body: {
      name: "Anthropic SDK Drop-In Agent",
      model: { id: "claude-sonnet-4-6", speed: "standard" },
      system: "You are a formally verified managed agent.",
      metadata: { source: "anthropic-sdk-blackbox" },
    },
  });
  assert.equal(agent.model, "claude-sonnet-4-6");
  assert.equal(agent.spec.system, "You are a formally verified managed agent.");
  assert.equal(agent.spec.model_config.speed, "standard");

  // 9. Official CMA Session (`agent` object + top-level `environment_id` / `vault_ids` / `title`)
  const session = await client.post("/v1/sessions", {
    body: {
      agent: { type: "agent", id: agent.agent_id, version: agent.version },
      environment_id: env.id,
      vault_ids: [vault.vault_id],
      title: "Official Anthropic SDK Drop-In Session",
      metadata: { sdk: "@anthropic-ai/sdk" },
    },
  });
  assert.equal(session.agent_id, agent.agent_id);
  assert.equal(session.config.environment_id, env.id);
  assert.deepEqual(session.config.vault_ids, [vault.vault_id]);
  assert.equal(session.config.title, "Official Anthropic SDK Drop-In Session");

  // 10. Official CMA Events (`content: [{ type: "text", text }]`) + Idempotency-Key
  const idemKey = `sdk_idem_${Date.now()}`;
  const evRes1 = await client.post(`/v1/sessions/${session.session_id}/events`, {
    headers: { "idempotency-key": idemKey },
    body: {
      events: [
        {
          type: "user.message",
          content: [{ type: "text", text: "Hello from official @anthropic-ai/sdk!" }],
        },
      ],
    },
  });
  assert.equal(evRes1.events.length, 1);
  assert.equal(evRes1.events[0].payload.text, "Hello from official @anthropic-ai/sdk!");
  assert.ok(Array.isArray(evRes1.events[0].payload.content));

  if (verifyLiveTurn) {
    // Idempotency replay returns identical event_id
    const evRes2 = await client.post(`/v1/sessions/${session.session_id}/events`, {
      headers: { "idempotency-key": idemKey },
      body: {
        events: [
          {
            type: "user.message",
            content: [{ type: "text", text: "Hello from official @anthropic-ai/sdk!" }],
          },
        ],
      },
    });
    assert.equal(evRes2.events[0].event_id, evRes1.events[0].event_id);

    // 11. Live SSE stream with official `anthropic-beta: managed-agents-2026-04-01` & `event_deltas[]`
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const sseResp = await fetch(
      `${baseURL}/v1/sessions/${session.session_id}/events/stream?event_deltas[]=agent.message`,
      {
        headers: {
          "x-api-key": apiKey,
          "anthropic-beta": "managed-agents-2026-04-01",
          "anthropic-version": "2023-06-01",
          accept: "text/event-stream",
        },
        signal: controller.signal,
      },
    );
    assert.equal(sseResp.status, 200);
    assert.ok((sseResp.headers.get("content-type") || "").includes("text/event-stream"));

    const reader = sseResp.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let sawAgentMessage = false;
    let sawIdle = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (buf.includes('"agent.message"')) sawAgentMessage = true;
      if (buf.includes('"session.status_idle"')) {
        sawIdle = true;
        break;
      }
    }
    clearTimeout(timer);
    controller.abort();
    await reader.cancel().catch(() => {});
    assert.ok(sawAgentMessage, `[${label}] live SSE did not emit agent.message`);
    assert.ok(sawIdle, `[${label}] live SSE did not emit session.status_idle`);

    // 12. ATIF-v1.6 trajectory projection via SDK client
    const traj = await client.get(`/v1/sessions/${session.session_id}/trajectory?format=atif`);
    assert.equal(traj.schema_version, "ATIF-v1.6");
    assert.ok(Array.isArray(traj.steps) && traj.steps.length >= 2);
  }

  console.log(
    `  OK [${label}]: models, beta.skills, beta.files, environments/builds, vaults(INV-SEC3), CMA agents/sessions/events${verifyLiveTurn ? ", live SSE + ATIF-v1.6" : ""} passed 100%.`,
  );
}

async function main() {
  const apiKey = "oma_anthropic_sdk_blackbox_key";
  let rustHost = null;
  let cloudHost = null;
  try {
    rustHost = await spawnRustHost(apiKey);
    cloudHost = await startCloudKernelHttpServer(apiKey);
    await runAnthropicSdkSuite("Rust openma-host (SQLite)", rustHost.url, apiKey, {
      verifyLiveTurn: true,
    });
    await runAnthropicSdkSuite("Cloud Hono + WASM (CF/Vercel zero-drift)", cloudHost.url, apiKey, {
      verifyLiveTurn: false,
    });
    console.log(
      "\nALL OFFICIAL @anthropic-ai/sdk BLACK-BOX CONFORMANCE CHECKS PASSED (Rust Host + Cloud WASM/Hono).",
    );
  } finally {
    if (rustHost) rustHost.proc.kill("SIGTERM");
    if (cloudHost) cloudHost.server.close();
  }
}

main().catch((err) => {
  console.error("ANTHROPIC SDK BLACK-BOX CONFORMANCE FAILED:", err);
  process.exit(1);
});
