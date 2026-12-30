#!/usr/bin/env node
/**
 * End-to-End Verification for `scripts/migrate-v1-to-v2.mjs`:
 *   1. Seeds a realistic v1 (`origin/main`) SQLite DB with ALL migratable v1 tables + sparse event_seq
 *      + redacted memory version + legacy non-kernel table (`managed_dreams`)
 *   2. Verifies `--dry-run` reports exact counts and advisories with zero target writes
 *   3. Runs live migration `--from v1.db --to v2.db --verify`
 *   4. Boots a LIVE Rust `openma-host` against the migrated `v2.db` (`SqlxSqliteStorage`) and reads
 *      back EVERY domain over real HTTP `/v1/*` endpoints!
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { migrateV1SqliteToV2 } from "./migrate-v1-to-v2.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function seedV1Database(v1Path) {
  const db = new DatabaseSync(v1Path);
  db.exec(`
    CREATE TABLE managed_agents (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, document TEXT NOT NULL, version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
    CREATE TABLE managed_agent_versions (agent_id TEXT NOT NULL, workspace_id TEXT NOT NULL, version INTEGER NOT NULL, document TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (agent_id, version));
    CREATE TABLE managed_sessions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL, agent_id TEXT NOT NULL, agent_version INTEGER NOT NULL, environment_id TEXT NOT NULL, deployment_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
    CREATE TABLE managed_session_threads (workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
    CREATE TABLE managed_session_events (workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, thread_id TEXT, id TEXT NOT NULL, type TEXT NOT NULL, document TEXT NOT NULL, processed_at INTEGER NOT NULL, event_seq INTEGER);
    CREATE TABLE managed_vaults (workspace_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
    CREATE TABLE managed_credentials (workspace_id TEXT NOT NULL, vault_id TEXT NOT NULL, id TEXT NOT NULL, sealed_document TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
    CREATE TABLE managed_skills (workspace_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE managed_skill_versions (workspace_id TEXT NOT NULL, skill_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, document TEXT NOT NULL, archive BLOB NOT NULL, archive_filename TEXT NOT NULL, archive_media_type TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE managed_files (workspace_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, created_at INTEGER NOT NULL, scope_id TEXT);
    CREATE TABLE managed_memory_stores (workspace_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
    CREATE TABLE managed_memories (workspace_id TEXT NOT NULL, memory_store_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL, path TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE managed_memory_versions (workspace_id TEXT NOT NULL, memory_store_id TEXT NOT NULL, id TEXT NOT NULL, memory_id TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL, operation TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL, redacted_at INTEGER);
    CREATE TABLE managed_environments (workspace_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
    CREATE TABLE managed_tunnels (workspace_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, archived_at INTEGER);
    CREATE TABLE managed_deployments (workspace_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, sealed_resource_secrets TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
    CREATE TABLE managed_deployment_runs (workspace_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE usage_events (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT, kind TEXT NOT NULL, value INTEGER NOT NULL, created_at INTEGER NOT NULL, billed_at INTEGER);
    CREATE TABLE managed_dreams (workspace_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, archived_at INTEGER);
    CREATE TABLE managed_user_profiles (workspace_id TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, created_at INTEGER NOT NULL);
  `);

  const now = 1766500000000;
  db.prepare(
    "INSERT INTO managed_agents VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("agt_v1_1", "default", JSON.stringify({ name: "Legacy SRE Agent", model: { provider: "anthropic", id: "claude-sonnet-4-6" } }), 2, now, now + 1000, null);
  db.prepare(
    "INSERT INTO managed_agent_versions VALUES (?, ?, ?, ?, ?)",
  ).run("agt_v1_1", "default", 1, JSON.stringify({ name: "Legacy SRE Agent", provider: "anthropic", model: "claude-sonnet-4-5" }), now);
  db.prepare(
    "INSERT INTO managed_agent_versions VALUES (?, ?, ?, ?, ?)",
  ).run("agt_v1_1", "default", 2, JSON.stringify({ name: "Legacy SRE Agent", provider: "anthropic", model: "claude-sonnet-4-6" }), now + 1000);

  db.prepare(
    "INSERT INTO managed_environments VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "default",
    "env_v1_1",
    JSON.stringify({
      name: "V1 Cloud Sandbox",
      config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["api.github.com"] } },
      _oma: { sandbox_image: "node:24-slim" },
    }),
    1,
    now,
    now,
    null,
  );

  db.prepare(
    "INSERT INTO managed_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("sess_v1_1", "default", JSON.stringify({ title: "Incident #42" }), 1, "agt_v1_1", 2, "env_v1_1", null, "idle", now, now + 5000, null);

  db.prepare(
    "INSERT INTO managed_session_threads VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("default", "sess_v1_1", "sub_1", JSON.stringify({ role: "subagent" }), now + 2000, now + 4000, null);

  // Sparse v1 event_seq values (10, 25, 42 on main; 100 on sub_1) -> must re-sequence gap-free 1,2,3 and 1!
  const insEv = db.prepare(
    "INSERT INTO managed_session_events VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insEv.run("default", "sess_v1_1", null, "ev_1", "user.message", JSON.stringify({ text: "check prod" }), now + 100, 10);
  insEv.run("default", "sess_v1_1", "main", "ev_2", "agent.message", JSON.stringify({ text: "checking" }), now + 200, 25);
  insEv.run("default", "sess_v1_1", "main", "ev_3", "user.message", JSON.stringify({ text: "thanks" }), now + 300, 42);
  insEv.run("default", "sess_v1_1", "sub_1", "ev_sub_1", "agent.message", JSON.stringify({ text: "subagent report" }), now + 250, 100);

  db.prepare("INSERT INTO managed_vaults VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "default",
    "vlt_v1_1",
    JSON.stringify({ display_name: "Prod Keys" }),
    1,
    now,
    now,
    null,
  );
  db.prepare("INSERT INTO managed_credentials VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "default",
    "vlt_v1_1",
    "cred_v1_1",
    "opaque_v1_ciphertext",
    1,
    now,
    now,
    null,
  );

  db.prepare("INSERT INTO managed_skills VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "default",
    "skl_v1_1",
    JSON.stringify({ display_title: "Runbook Skill" }),
    1,
    "custom",
    now,
    now,
  );
  db.prepare("INSERT INTO managed_skill_versions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "default",
    "skl_v1_1",
    "skv_1",
    "1",
    JSON.stringify({}),
    Buffer.from("# Skill body\n"),
    "SKILL.md",
    "text/markdown",
    now,
  );

  db.prepare("INSERT INTO managed_files VALUES (?, ?, ?, ?, ?)").run(
    "default",
    "file_v1_1",
    JSON.stringify({ filename: "report.md", mime_type: "text/markdown", size_bytes: 12 }),
    now,
    null,
  );

  db.prepare("INSERT INTO managed_memory_stores VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "default",
    "ms_v1_1",
    JSON.stringify({ name: "Ops Memory", description: "Postmortems" }),
    1,
    now,
    now,
    null,
  );
  db.prepare("INSERT INTO managed_memories VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "default",
    "ms_v1_1",
    "mem_v1_1",
    JSON.stringify({ content: "Always verify backups" }),
    2,
    "runbooks/backups.md",
    now,
    now + 500,
  );
  db.prepare("INSERT INTO managed_memory_versions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "default",
    "ms_v1_1",
    "mv_1",
    "mem_v1_1",
    JSON.stringify({ content: "PII secret leaked in v1" }),
    1,
    "create",
    "user",
    "usr_1",
    now,
    now + 200, // redacted! Must strip content & sha256 in v2 (`INV-S12`)
  );
  db.prepare("INSERT INTO managed_memory_versions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "default",
    "ms_v1_1",
    "mv_2",
    "mem_v1_1",
    JSON.stringify({ content: "Always verify backups" }),
    2,
    "update",
    "user",
    "usr_1",
    now + 500,
    null,
  );

  db.prepare("INSERT INTO usage_events (tenant_id, session_id, agent_id, kind, value, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    "default",
    "sess_v1_1",
    "agt_v1_1",
    "input_tokens",
    1250,
    now + 400,
  );

  db.prepare("INSERT INTO managed_tunnels VALUES (?, ?, ?, ?, ?, ?)").run(
    "default",
    "tnl_v1_1",
    JSON.stringify({
      tunnel: {
        id: "tnl_v1_1",
        displayName: "Legacy VPC Tunnel",
        domain: "tnl_v1_1.tunnels.openma.local",
        connectorTokenId: "ttok_v1_1",
        createdAt: new Date(now).toISOString(),
        archivedAt: null,
      },
      certificates: [
        {
          id: "tcert_v1_1",
          tunnelId: "tnl_v1_1",
          fingerprint: "a".repeat(64),
          expiresAt: "2030-01-01T00:00:00Z",
          createdAt: new Date(now).toISOString(),
          archivedAt: null,
        },
      ],
    }),
    2,
    now,
    null,
  );

  db.prepare("INSERT INTO managed_deployments VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "default",
    "dep_v1_1",
    JSON.stringify({
      name: "Legacy Nightly Sweep",
      agent: { id: "agt_v1_1", type: "agent", version: 2 },
      environmentId: "env_v1_1",
      status: "active",
      initialEvents: [{ type: "user.message", content: [{ type: "text", text: "Sweep logs" }] }],
    }),
    "[]",
    1,
    now,
    now,
    null,
  );
  db.prepare("INSERT INTO managed_deployment_runs VALUES (?, ?, ?, ?, ?)").run(
    "default",
    "drun_v1_1",
    JSON.stringify({
      id: "drun_v1_1",
      deploymentId: "dep_v1_1",
      agent: { id: "agt_v1_1", type: "agent", version: 2 },
      triggerContext: { kind: "manual" },
      sessionId: "sess_v1_1",
      error: null,
    }),
    1,
    now + 1000,
  );

  db.prepare("INSERT INTO managed_dreams VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "default",
    "drm_v1_1",
    JSON.stringify({
      inputs: [{ type: "memory_store", memoryStoreId: "ms_v1_1" }],
      model: { id: "claude-sonnet-4-6" },
      instructions: "Keep operational runbooks",
      outputBehavior: { type: "create_new" },
      outputs: [{ type: "memory_store", memoryStoreId: "ms_v1_1" }],
      endedAt: new Date(now + 2000).toISOString(),
    }),
    2,
    "completed",
    now,
    null,
  );

  // Legacy skipped table
  db.prepare("INSERT INTO managed_user_profiles VALUES (?, ?, ?, ?)").run(
    "default",
    "uprof_1",
    JSON.stringify({ role: "legacy" }),
    now,
  );

  db.close();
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

async function main() {
  const workdir = mkdtempSync(join(tmpdir(), "openma-v1-to-v2-e2e-"));
  const v1Db = join(workdir, "v1.sqlite");
  const v2Db = join(workdir, "v2.sqlite");

  try {
    seedV1Database(v1Db);

    // 1. Dry-run audit (zero writes!)
    const dry = migrateV1SqliteToV2({ fromPath: v1Db, toPath: v2Db, dryRun: true });
    assert.equal(dry.mode, "dry_run");
    assert.equal(existsSync(v2Db), false, "dry-run must NOT create target file");
    assert.equal(dry.v1_counts.managed_agents, 1);
    assert.equal(dry.v1_counts.managed_session_events, 4);
    assert.equal(dry.v1_counts.managed_dreams, 1);
    assert.equal(dry.legacy_skipped.managed_user_profiles, 1);
    assert.ok(dry.advisories.length >= 2);

    // 2. Live migration + post-migration invariant verification
    const res = migrateV1SqliteToV2({ fromPath: v1Db, toPath: v2Db, verify: true });
    assert.equal(res.mode, "migrated");
    assert.equal(res.migrated_counts.agents, 1);
    assert.equal(res.migrated_counts.agent_versions, 2);
    assert.equal(res.migrated_counts.sessions, 1);
    assert.equal(res.migrated_counts.session_threads, 2);
    assert.equal(res.migrated_counts.session_events, 4);
    assert.equal(res.migrated_counts.vaults, 1);
    assert.equal(res.migrated_counts.credentials, 1);
    assert.equal(res.migrated_counts.skills, 1);
    assert.equal(res.migrated_counts.skill_versions, 1);
    assert.equal(res.migrated_counts.files, 1);
    assert.equal(res.migrated_counts.memory_stores, 1);
    assert.equal(res.migrated_counts.memories, 1);
    assert.equal(res.migrated_counts.memory_versions, 2);
    assert.equal(res.migrated_counts.bonds_environments, 1);
    assert.equal(res.migrated_counts.bonds_tunnels, 1);
    assert.equal(res.migrated_counts.bonds_matter_deployments, 1);
    assert.equal(res.migrated_counts.bonds_matter_deployment_runs, 1);
    assert.equal(res.migrated_counts.bonds_dreams, 1);
    assert.equal(res.migrated_counts.usage_events, 1);
    assert.equal(res.verification.ok, true);
    assert.equal(res.verification.gap_free_events_checked, 4);
    assert.equal(res.verification.redaction_tombstones_clean, true);

    // 3. Boot LIVE Rust `openma-host` against the migrated `v2.sqlite` and verify every HTTP endpoint!
    const hostBin = resolveOpenmaHostBinary();
    assert.ok(hostBin, "openma-host binary must be built to verify live v2 SQLite readback");

    const port = await getFreePort();
    const hostProc = spawn(
      hostBin,
      ["--role", "api", "--bind", `127.0.0.1:${port}`, "--db", `sqlite://${v2Db}`, "--workdir", workdir],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, OPENMA_API_KEY: "oma_mig_key" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const base = `http://127.0.0.1:${port}`;
    const hdrs = { "x-api-key": "oma_mig_key" };
    try {
      await waitForHttpOk(`${base}/healthz`, 20_000);

      const agents = await fetch(`${base}/v1/agents`, { headers: hdrs }).then((r) => r.json());
      assert.equal(agents.data.length, 1);
      assert.equal(agents.data[0].name, "Legacy SRE Agent");
      assert.equal(agents.data[0].version, 2);

      const sessions = await fetch(`${base}/v1/sessions`, { headers: hdrs }).then((r) => r.json());
      assert.equal(sessions.data.length, 1);
      assert.equal(sessions.data[0].session_id, "sess_v1_1");

      const threads = await fetch(`${base}/v1/sessions/sess_v1_1/threads`, { headers: hdrs }).then((r) => r.json());
      assert.equal(threads.data.length, 2);

      const events = await fetch(`${base}/v1/sessions/sess_v1_1/events`, { headers: hdrs }).then((r) => r.json());
      assert.equal(events.data.length, 4);
      const mainSeqs = events.data.filter((e) => e.thread_id === "main").map((e) => e.thread_seq);
      const subSeqs = events.data.filter((e) => e.thread_id === "sub_1").map((e) => e.thread_seq);
      assert.deepEqual(mainSeqs, [1, 2, 3], "main thread events must be gap-free 1..3");
      assert.deepEqual(subSeqs, [1], "sub_1 thread events must be gap-free 1");

      const vaults = await fetch(`${base}/v1/vaults`, { headers: hdrs }).then((r) => r.json());
      assert.equal(vaults.data[0].name, "Prod Keys");

      const creds = await fetch(`${base}/v1/vaults/vlt_v1_1/credentials`, { headers: hdrs }).then((r) => r.json());
      assert.equal(creds.data.length, 1);
      assert.equal(creds.data[0].ciphertext, undefined, "INV-SEC3: wire summary must NEVER leak ciphertext");

      const memStores = await fetch(`${base}/v1/memory-stores`, { headers: hdrs }).then((r) => r.json());
      assert.equal(memStores.data[0].name, "Ops Memory");
      const memVers = await fetch(
        `${base}/v1/memory-stores/ms_v1_1/memories/mem_v1_1/versions`,
        { headers: hdrs },
      ).then((r) => r.json());
      assert.equal(memVers.data.length, 2);
      const redactedVer = memVers.data.find((v) => v.version_id === "mv_1");
      assert.ok(redactedVer.redacted_at_ms > 0);
      assert.equal(redactedVer.inline_content, null);

      const envs = await fetch(`${base}/v1/environments`, { headers: hdrs }).then((r) => r.json());
      assert.equal(envs.data.length, 1);
      assert.equal(envs.data[0].name, "V1 Cloud Sandbox");

      const tunnels = await fetch(`${base}/v1/tunnels`, { headers: hdrs }).then((r) => r.json());
      assert.equal(tunnels.data.length, 1);
      assert.equal(tunnels.data[0].id, "tnl_v1_1");
      assert.equal(tunnels.data[0].display_name, "Legacy VPC Tunnel");
      const tnlTok = await fetch(`${base}/v1/tunnels/tnl_v1_1/reveal_token`, {
        method: "POST",
        headers: hdrs,
      }).then((r) => r.json());
      assert.ok(tnlTok.tunnel_token.startsWith("tnl_tok_"));
      const tnlCerts = await fetch(`${base}/v1/tunnels/tnl_v1_1/certificates`, {
        headers: hdrs,
      }).then((r) => r.json());
      assert.equal(tnlCerts.data.length, 1);
      assert.equal(tnlCerts.data[0].id, "tcert_v1_1");

      const deps = await fetch(`${base}/v1/deployments`, { headers: hdrs }).then((r) => r.json());
      assert.equal(deps.data.length, 1);
      assert.equal(deps.data[0].id, "dep_v1_1");
      assert.equal(deps.data[0].bond, "openmatter");
      const depRuns = await fetch(`${base}/v1/deployment_runs?deployment_id=dep_v1_1`, {
        headers: hdrs,
      }).then((r) => r.json());
      assert.equal(depRuns.data.length, 1);
      assert.equal(depRuns.data[0].id, "drun_v1_1");

      const dreams = await fetch(`${base}/v1/dreams`, { headers: hdrs }).then((r) => r.json());
      assert.equal(dreams.data.length, 1);
      assert.equal(dreams.data[0].id, "drm_v1_1");
      assert.equal(dreams.data[0].status, "completed");
      assert.equal(dreams.data[0].outputs[0].memory_store_id, "ms_v1_1");

      const skills = await fetch(`${base}/v1/skills`, { headers: hdrs }).then((r) => r.json());
      assert.equal(skills.data[0].name, "Runbook Skill");

      const files = await fetch(`${base}/v1/files`, { headers: hdrs }).then((r) => r.json());
      assert.equal(files.data[0].filename, "report.md");

      const usage = await fetch(`${base}/v1/usage`, { headers: hdrs }).then((r) => r.json());
      assert.equal(usage.totals.input_tokens, 1250);

      console.log(
        "OK v1 -> v2 SQLite migration E2E verified | 15/15 domain tables migrated | gap-free 1..N threads | INV-S12 redaction clean | live Rust openma-host HTTP readback 100% green",
      );
    } finally {
      if (hostProc.exitCode === null) {
        hostProc.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => hostProc.once("exit", r)),
          new Promise((r) => setTimeout(r, 2000)),
        ]);
      }
    }
  } finally {
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error("V1 -> V2 MIGRATION E2E FAILED:", err);
  process.exit(1);
});
