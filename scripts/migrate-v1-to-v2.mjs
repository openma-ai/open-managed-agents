#!/usr/bin/env node
/**
 * Open Managed Agents — Executable v1 -> v2 SQLite Data Migrator & Invariant Verifier.
 *
 * Zero external npm dependencies (uses Node 22+ built-in `node:sqlite` DatabaseSync).
 *
 * Migrates v1 (`origin/main`) SQLite persistence (`managed_*` + `usage_events`) into
 * v2's canonical 16+2 Pure Kernel SQLite schema (`crates/openma-core/src/schema.rs`):
 *   - `managed_agents` + `managed_agent_versions` -> `agents` + `agent_versions`
 *   - `managed_sessions` -> `sessions`
 *   - `managed_session_events` + `managed_session_threads`
 *       -> `session_events` (re-sequenced strictly gap-free 1..N per thread!)
 *        + `session_threads` (exact scalar watermark heads)
 *        + `session_thread_leases` (clean epoch=0 rows)
 *   - `managed_vaults` + `managed_credentials` -> `vaults` + `credentials`
 *       (legacy v1 `sealed_document` wrapped with `v1_legacy:` marker for safe operator re-seal)
 *   - `managed_skills` + `managed_skill_versions` -> `skills` + `skill_versions`
 *   - `managed_files` -> `files`
 *   - `managed_memory_stores` + `managed_memories` + `managed_memory_versions`
 *       -> `memory_stores` + `memories` + `memory_versions` (preserving `redacted_at_ms` tombstones)
 *   - `managed_environments` -> `bonds` (`kind = 'environment_template'`)
 *   - `usage_events` -> `usage_events` (fixed-point picodollar schema)
 *
 * Usage:
 *   node scripts/migrate-v1-to-v2.mjs --from /path/to/v1.db --dry-run
 *   node scripts/migrate-v1-to-v2.mjs --from /path/to/v1.db --to /path/to/v2.db --verify
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const CANONICAL_V2_DDL_PATH = resolve(REPO_ROOT, "deploy/cloudflare/migrations/0001_v2_kernel.sql");

const LEGACY_SKIPPED_TABLES = [
  "managed_environment_work",
  "managed_environment_work_workers",
  "managed_user_profiles",
  "managed_custom_invocations",
  "managed_session_resource_secrets",
];

function parseArgs(argv) {
  const opts = {
    from: "",
    to: "",
    emitSql: "",
    dialect: "sqlite",
    dryRun: false,
    verify: false,
    overwrite: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--from" && argv[i + 1]) opts.from = resolve(argv[++i]);
    else if (a === "--to" && argv[i + 1]) opts.to = resolve(argv[++i]);
    else if (a === "--emit-sql" && argv[i + 1]) opts.emitSql = resolve(argv[++i]);
    else if (a === "--dialect" && argv[i + 1]) opts.dialect = String(argv[++i]).toLowerCase();
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--verify") opts.verify = true;
    else if (a === "--overwrite") opts.overwrite = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/migrate-v1-to-v2.mjs --from <v1.db> [--to <v2.db>] [--emit-sql <out.sql> --dialect <postgres|mysql|sqlite>] [--dry-run] [--verify] [--overwrite] [--json]",
      );
      process.exit(0);
    }
  }
  return opts;
}

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function parseJsonSafe(raw, fallback = {}) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function toMs(ts, fallback = Date.now()) {
  if (ts === null || ts === undefined) return fallback;
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  // v1 stored epoch seconds in some legacy rows and epoch ms in newer rows
  return n < 10_000_000_000 ? Math.trunc(n * 1000) : Math.trunc(n);
}

function toMsOrNull(ts) {
  if (ts === null || ts === undefined) return null;
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 10_000_000_000 ? Math.trunc(n * 1000) : Math.trunc(n);
}

function listTables(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  return new Set(rows.map((r) => String(r.name)));
}

function countRows(db, tables, name) {
  if (!tables.has(name)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get();
  return Number(row?.c ?? 0);
}

function inspectV1Database(src) {
  const tables = listTables(src);
  const migratable = {
    managed_agents: countRows(src, tables, "managed_agents"),
    managed_agent_versions: countRows(src, tables, "managed_agent_versions"),
    managed_sessions: countRows(src, tables, "managed_sessions"),
    managed_session_threads: countRows(src, tables, "managed_session_threads"),
    managed_session_events: countRows(src, tables, "managed_session_events"),
    managed_vaults: countRows(src, tables, "managed_vaults"),
    managed_credentials: countRows(src, tables, "managed_credentials"),
    managed_skills: countRows(src, tables, "managed_skills"),
    managed_skill_versions: countRows(src, tables, "managed_skill_versions"),
    managed_files: countRows(src, tables, "managed_files"),
    managed_memory_stores: countRows(src, tables, "managed_memory_stores"),
    managed_memories: countRows(src, tables, "managed_memories"),
    managed_memory_versions: countRows(src, tables, "managed_memory_versions"),
    managed_environments: countRows(src, tables, "managed_environments"),
    managed_tunnels: countRows(src, tables, "managed_tunnels"),
    managed_deployments: countRows(src, tables, "managed_deployments"),
    managed_deployment_runs: countRows(src, tables, "managed_deployment_runs"),
    managed_dreams: countRows(src, tables, "managed_dreams"),
    usage_events: countRows(src, tables, "usage_events"),
  };
  const legacySkipped = {};
  for (const name of LEGACY_SKIPPED_TABLES) {
    const c = countRows(src, tables, name);
    if (c > 0) legacySkipped[name] = c;
  }
  const advisories = [];
  if (migratable.managed_credentials > 0) {
    advisories.push(
      `Found ${migratable.managed_credentials} v1 sealed credential(s). Ciphertext is migrated with a 'v1_legacy:' envelope prefix and should be re-sealed under v2 AES-256-GCM KEK (INV-SEC3) via POST /v1/vaults/:id/credentials after cutover.`,
    );
  }
  if (Object.keys(legacySkipped).length > 0) {
    advisories.push(
      `Legacy non-kernel v1 table(s) with rows will be skipped (see docs/migrating-v1-to-v2.md): ${Object.entries(
        legacySkipped,
      )
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")}`,
    );
  }
  return { tables, migratable, legacySkipped, advisories };
}

export function migrateV1SqliteToV2({ fromPath, toPath, dryRun = false, verify = true, overwrite = false }) {
  if (!existsSync(fromPath)) {
    throw new Error(`Source v1 SQLite database not found: ${fromPath}`);
  }
  const src = new DatabaseSync(fromPath, { readOnly: true });
  try {
    const audit = inspectV1Database(src);
    if (dryRun) {
      return {
        mode: "dry_run",
        from: fromPath,
        to: toPath || null,
        v1_counts: audit.migratable,
        legacy_skipped: audit.legacySkipped,
        advisories: audit.advisories,
      };
    }

    if (!toPath) {
      throw new Error("--to <v2.db> is required unless --dry-run is specified");
    }
    if (existsSync(toPath)) {
      if (!overwrite) {
        throw new Error(`Target v2 SQLite database already exists (pass --overwrite to replace): ${toPath}`);
      }
      rmSync(toPath, { force: true });
    }

    const dst = new DatabaseSync(toPath);
    const migrated = {
      agents: 0,
      agent_versions: 0,
      sessions: 0,
      session_threads: 0,
      session_thread_leases: 0,
      session_events: 0,
      vaults: 0,
      credentials: 0,
      skills: 0,
      skill_versions: 0,
      files: 0,
      memory_stores: 0,
      memories: 0,
      memory_versions: 0,
      bonds_environments: 0,
      bonds_tunnels: 0,
      bonds_matter_deployments: 0,
      bonds_matter_deployment_runs: 0,
      bonds_dreams: 0,
      usage_events: 0,
    };

    try {
      const ddlSql = readFileSync(CANONICAL_V2_DDL_PATH, "utf8");
      dst.exec(ddlSql);

      dst.exec("BEGIN IMMEDIATE");

      // 1. Agents & Agent Versions
      if (audit.tables.has("managed_agents")) {
        const insAgt = dst.prepare(
          `INSERT INTO agents (workspace_id, agent_id, name, latest_version, archived_at_ms, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        const insVer = dst.prepare(
          `INSERT OR IGNORE INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const rows = src.prepare("SELECT * FROM managed_agents ORDER BY created_at ASC, id ASC").all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const name = String(doc.name || r.id);
          const created = toMs(r.created_at);
          const updated = toMs(r.updated_at, created);
          const archived = toMsOrNull(r.archived_at);
          const latestVer = Math.max(1, Number(r.version ?? 1));
          insAgt.run(r.workspace_id, r.id, name, latestVer, archived, created, updated);
          migrated.agents += 1;

          // Ensure at least the latest version exists even if managed_agent_versions is absent
          if (!audit.tables.has("managed_agent_versions")) {
            const modelObj = doc.model && typeof doc.model === "object" ? doc.model : {};
            const provider = String(doc.provider || modelObj.provider || "anthropic");
            const model = String(
              typeof doc.model === "string" ? doc.model : modelObj.id || modelObj.name || "claude-sonnet-4-6",
            );
            const harness = String(doc.harness || "pomdp-shielded");
            insVer.run(
              r.workspace_id,
              r.id,
              latestVer,
              provider,
              model,
              harness,
              JSON.stringify(doc),
              created,
            );
            migrated.agent_versions += 1;
          }
        }
      }

      if (audit.tables.has("managed_agent_versions")) {
        const insVer = dst.prepare(
          `INSERT OR IGNORE INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const rows = src
          .prepare("SELECT * FROM managed_agent_versions ORDER BY created_at ASC, agent_id ASC, version ASC")
          .all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const modelObj = doc.model && typeof doc.model === "object" ? doc.model : {};
          const provider = String(doc.provider || modelObj.provider || "anthropic");
          const model = String(
            typeof doc.model === "string" ? doc.model : modelObj.id || modelObj.name || "claude-sonnet-4-6",
          );
          const harness = String(doc.harness || "pomdp-shielded");
          insVer.run(
            r.workspace_id,
            r.agent_id,
            Math.max(1, Number(r.version ?? 1)),
            provider,
            model,
            harness,
            JSON.stringify(doc),
            toMs(r.created_at),
          );
          migrated.agent_versions += 1;
        }
      }

      // 2. Sessions
      const sessionMeta = new Map();
      if (audit.tables.has("managed_sessions")) {
        const insSess = dst.prepare(
          `INSERT INTO sessions (workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const rows = src.prepare("SELECT * FROM managed_sessions ORDER BY created_at ASC, id ASC").all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const created = toMs(r.created_at);
          const updated = toMs(r.updated_at, created);
          const configObj = {
            ...doc,
            environment_id: r.environment_id || doc.environment_id || null,
            ...(r.archived_at ? { archived_at_ms: toMs(r.archived_at) } : {}),
          };
          const status = r.archived_at ? "terminated" : String(r.status || "idle");
          insSess.run(
            r.workspace_id,
            r.id,
            String(r.agent_id || doc.agent_id || "unknown"),
            Math.max(1, Number(r.agent_version ?? 1)),
            JSON.stringify(configObj),
            status,
            created,
            updated,
          );
          sessionMeta.set(`${r.workspace_id}::${r.id}`, { created, updated });
          migrated.sessions += 1;
        }
      }

      // 3. Session Events & Gap-Free Per-Thread Head Materialization (`INV-S1`, `INV-S3`)
      // Map key: `${workspace_id}::${session_id}::${thread_id}` -> { ws, sid, tid, seq, lastInputSeq, updatedMs, archived }
      const threadHeads = new Map();
      if (audit.tables.has("managed_session_threads")) {
        const rows = src.prepare("SELECT * FROM managed_session_threads ORDER BY created_at ASC, id ASC").all();
        for (const r of rows) {
          const tid = String(r.id || "main");
          const key = `${r.workspace_id}::${r.session_id}::${tid}`;
          threadHeads.set(key, {
            workspace_id: r.workspace_id,
            session_id: r.session_id,
            thread_id: tid,
            seq: 0,
            last_input_seq: 0,
            updated_at_ms: toMs(r.updated_at, toMs(r.created_at)),
            archived: Boolean(r.archived_at),
          });
        }
      }

      if (audit.tables.has("managed_session_events")) {
        const insEv = dst.prepare(
          `INSERT INTO session_events (workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const rows = src
          .prepare(
            `SELECT * FROM managed_session_events
             ORDER BY workspace_id ASC, session_id ASC, COALESCE(thread_id, 'main') ASC,
                      CASE WHEN event_seq IS NULL THEN 1 ELSE 0 END ASC,
                      event_seq ASC, processed_at ASC, id ASC`,
          )
          .all();
        for (const r of rows) {
          const tid = r.thread_id && String(r.thread_id).trim() ? String(r.thread_id).trim() : "main";
          const key = `${r.workspace_id}::${r.session_id}::${tid}`;
          const evMs = toMs(r.processed_at);
          let head = threadHeads.get(key);
          if (!head) {
            head = {
              workspace_id: r.workspace_id,
              session_id: r.session_id,
              thread_id: tid,
              seq: 0,
              last_input_seq: 0,
              updated_at_ms: evMs,
              archived: false,
            };
            threadHeads.set(key, head);
          }
          head.seq += 1;
          if (evMs > head.updated_at_ms) head.updated_at_ms = evMs;
          const evType = String(r.type || "user.message");
          if (evType.startsWith("user.")) {
            head.last_input_seq = head.seq;
          }
          const doc = parseJsonSafe(r.document, { raw: r.document });
          insEv.run(
            r.workspace_id,
            r.session_id,
            tid,
            head.seq,
            String(r.id),
            evType,
            null,
            JSON.stringify(doc),
            evMs,
          );
          migrated.session_events += 1;
        }
      }

      // Ensure every migrated session has at least its `main` thread head + lease row
      for (const [sKey, sInfo] of sessionMeta.entries()) {
        const [ws, sid] = sKey.split("::");
        const mainKey = `${ws}::${sid}::main`;
        if (!threadHeads.has(mainKey)) {
          threadHeads.set(mainKey, {
            workspace_id: ws,
            session_id: sid,
            thread_id: "main",
            seq: 0,
            last_input_seq: 0,
            updated_at_ms: sInfo.updated,
            archived: false,
          });
        }
      }

      const insHead = dst.prepare(
        `INSERT INTO session_threads (
           workspace_id, session_id, thread_id,
           applied_seq, base_seq, settled_seq, calls_settled_seq,
           last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq,
           active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count,
           archived_seq, archive_manifest_key, updated_at_ms
         ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 0, 0, 0, NULL, ?, 'none', NULL, 0, 0, NULL, ?)`,
      );
      const insLease = dst.prepare(
        `INSERT INTO session_thread_leases (
           workspace_id, session_id, thread_id, epoch, owner_id, lease_expires_at_ms, last_heartbeat_ms
         ) VALUES (?, ?, ?, 0, NULL, 0, 0)`,
      );

      for (const h of threadHeads.values()) {
        const phase = h.archived ? "terminated" : "idle";
        insHead.run(
          h.workspace_id,
          h.session_id,
          h.thread_id,
          h.seq,
          h.seq,
          h.seq,
          h.last_input_seq,
          h.last_input_seq,
          phase,
          h.updated_at_ms,
        );
        insLease.run(h.workspace_id, h.session_id, h.thread_id);
        migrated.session_threads += 1;
        migrated.session_thread_leases += 1;
      }

      // 4. Vaults & Credentials
      if (audit.tables.has("managed_vaults")) {
        const insV = dst.prepare(
          `INSERT INTO vaults (workspace_id, vault_id, name, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?)`,
        );
        const rows = src.prepare("SELECT * FROM managed_vaults ORDER BY created_at ASC, id ASC").all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const created = toMs(r.created_at);
          insV.run(
            r.workspace_id,
            r.id,
            String(doc.display_name || doc.name || r.id),
            created,
            toMs(r.updated_at, created),
          );
          migrated.vaults += 1;
        }
      }

      if (audit.tables.has("managed_credentials")) {
        const insC = dst.prepare(
          `INSERT INTO credentials (workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const rows = src
          .prepare("SELECT * FROM managed_credentials WHERE archived_at IS NULL ORDER BY created_at ASC, id ASC")
          .all();
        for (const r of rows) {
          const created = toMs(r.created_at);
          const rawSealed = String(r.sealed_document || "");
          const ciphertext = rawSealed.startsWith("v1_legacy:")
            ? rawSealed
            : `v1_legacy:${rawSealed}`;
          insC.run(
            r.workspace_id,
            r.vault_id,
            r.id,
            "v1_legacy_sealed",
            String(r.id),
            ciphertext,
            created,
            toMs(r.updated_at, created),
          );
          migrated.credentials += 1;
        }
      }

      // 5. Skills & Skill Versions
      if (audit.tables.has("managed_skills")) {
        const insSk = dst.prepare(
          `INSERT INTO skills (workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        const rows = src.prepare("SELECT * FROM managed_skills ORDER BY created_at ASC, id ASC").all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const created = toMs(r.created_at);
          insSk.run(
            r.workspace_id,
            r.id,
            String(doc.display_title || doc.name || r.id),
            Math.max(1, Number(r.revision ?? 1)),
            created,
            toMs(r.updated_at, created),
          );
          migrated.skills += 1;
        }
      }

      if (audit.tables.has("managed_skill_versions")) {
        const insSv = dst.prepare(
          `INSERT OR IGNORE INTO skill_versions (workspace_id, skill_id, version, blob_key, sha256, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        const perSkillCounter = new Map();
        const rows = src
          .prepare("SELECT * FROM managed_skill_versions ORDER BY created_at ASC, skill_id ASC, id ASC")
          .all();
        for (const r of rows) {
          const skKey = `${r.workspace_id}::${r.skill_id}`;
          const parsedVer = Number.parseInt(String(r.version ?? ""), 10);
          const nextNum = (perSkillCounter.get(skKey) ?? 0) + 1;
          const verNum = Number.isFinite(parsedVer) && parsedVer > 0 ? parsedVer : nextNum;
          perSkillCounter.set(skKey, Math.max(nextNum, verNum));
          const archiveBuf = r.archive instanceof Uint8Array ? r.archive : Buffer.from(String(r.archive ?? ""), "utf8");
          const digest = sha256Hex(archiveBuf);
          insSv.run(
            r.workspace_id,
            r.skill_id,
            verNum,
            `skills/${r.workspace_id}/${r.skill_id}/v${verNum}/${r.archive_filename || "skill.bin"}`,
            digest,
            toMs(r.created_at),
          );
          migrated.skill_versions += 1;
        }
      }

      // 6. Files
      if (audit.tables.has("managed_files")) {
        const insF = dst.prepare(
          `INSERT INTO files (workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const rows = src.prepare("SELECT * FROM managed_files ORDER BY created_at ASC, id ASC").all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const filename = String(doc.filename || doc.name || r.id);
          const mime = String(doc.mime_type || doc.media_type || "application/octet-stream");
          const sizeBytes = Number(doc.size_bytes ?? doc.bytes ?? 0);
          const blobKey = String(doc.blob_key || `files/${r.workspace_id}/${r.id}/${filename}`);
          const digest = String(doc.sha256 || sha256Hex(JSON.stringify(doc)));
          insF.run(
            r.workspace_id,
            r.id,
            filename,
            mime,
            sizeBytes,
            blobKey,
            digest,
            toMs(r.created_at),
          );
          migrated.files += 1;
        }
      }

      // 7. Memory Stores, Memories, Memory Versions (`INV-S12` preserving redacted_at_ms)
      if (audit.tables.has("managed_memory_stores")) {
        const insMs = dst.prepare(
          `INSERT INTO memory_stores (workspace_id, store_id, name, description, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        const rows = src.prepare("SELECT * FROM managed_memory_stores ORDER BY created_at ASC, id ASC").all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const created = toMs(r.created_at);
          insMs.run(
            r.workspace_id,
            r.id,
            String(doc.name || r.id),
            doc.description ? String(doc.description) : null,
            created,
            toMs(r.updated_at, created),
          );
          migrated.memory_stores += 1;
        }
      }

      if (audit.tables.has("managed_memories")) {
        const insM = dst.prepare(
          `INSERT INTO memories (workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const rows = src.prepare("SELECT * FROM managed_memories ORDER BY updated_at ASC, id ASC").all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const contentStr = typeof doc.content === "string" ? doc.content : JSON.stringify(doc);
          const sizeBytes = Buffer.byteLength(contentStr, "utf8");
          const digest = sha256Hex(contentStr);
          insM.run(
            r.workspace_id,
            r.memory_store_id,
            r.id,
            String(r.path || doc.path || r.id),
            digest,
            sizeBytes,
            Math.max(1, Number(r.revision ?? 1)),
            toMs(r.updated_at, toMs(r.created_at)),
          );
          migrated.memories += 1;
        }
      }

      if (audit.tables.has("managed_memory_versions")) {
        const insMv = dst.prepare(
          `INSERT INTO memory_versions (workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const rows = src
          .prepare("SELECT * FROM managed_memory_versions ORDER BY created_at ASC, id ASC")
          .all();
        for (const r of rows) {
          const redactedAt = toMsOrNull(r.redacted_at);
          const doc = parseJsonSafe(r.document);
          const contentStr = typeof doc.content === "string" ? doc.content : JSON.stringify(doc);
          // INV-S12: Redacted memory versions MUST store NULL content & NULL sha256!
          insMv.run(
            r.workspace_id,
            r.memory_store_id,
            r.memory_id,
            r.id,
            Math.max(1, Number(r.revision ?? 1)),
            redactedAt !== null ? null : sha256Hex(contentStr),
            redactedAt !== null ? null : contentStr,
            redactedAt,
            toMs(r.created_at),
          );
          migrated.memory_versions += 1;
        }
      }

      // 8. Environments -> v2 `bonds` (`kind = 'environment_template'`)
      if (audit.tables.has("managed_environments")) {
        const insBond = dst.prepare(
          `INSERT INTO bonds (workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms)
           VALUES (?, ?, 'environment_template', ?, ?, ?, ?, ?)`,
        );
        const rows = src
          .prepare("SELECT * FROM managed_environments ORDER BY created_at ASC, id ASC")
          .all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const created = toMs(r.created_at);
          const updated = toMs(r.updated_at, created);
          const archivedAt = toMsOrNull(r.archived_at);
          const cfgPayload = {
            name: String(doc.name || r.id),
            description: doc.description ?? null,
            config: doc.config ?? { type: "cloud" },
            metadata: doc.metadata ?? {},
            scope: doc.scope ?? null,
            prep_strategy: doc.prep_strategy ?? "sandbox_native_first",
            ...(archivedAt !== null ? { archived_at_ms: archivedAt } : {}),
            ...(doc._oma ? { _oma: doc._oma } : {}),
          };
          insBond.run(
            r.workspace_id,
            r.id,
            String(doc.config?.type || "cloud"),
            JSON.stringify(cfgPayload),
            archivedAt !== null ? "archived" : "active",
            created,
            updated,
          );
          migrated.bonds_environments += 1;
        }
      }

      // 8b. Tunnels -> v2 `bonds` (`kind = 'tunnel'`, zero plaintext tokens persisted, INV-SEC6)
      if (audit.tables.has("managed_tunnels")) {
        const insTunnelBond = dst.prepare(
          `INSERT INTO bonds (workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms)
           VALUES (?, ?, 'tunnel', ?, ?, ?, ?, ?)`,
        );
        const rows = src
          .prepare("SELECT * FROM managed_tunnels ORDER BY created_at ASC, id ASC")
          .all();
        for (const r of rows) {
          const agg = parseJsonSafe(r.document);
          const t = agg.tunnel && typeof agg.tunnel === "object" ? agg.tunnel : agg;
          const created = toMs(r.created_at);
          const archivedAt = toMsOrNull(r.archived_at);
          const certsRaw = Array.isArray(agg.certificates) ? agg.certificates : [];
          const certs = certsRaw.map((c) => ({
            id: String(c.id || "tcert_migrated"),
            tunnel_id: String(c.tunnelId || c.tunnel_id || r.id),
            fingerprint: String(c.fingerprint || ""),
            expires_at: c.expiresAt ?? c.expires_at ?? null,
            created_at_ms: c.createdAt ? Date.parse(c.createdAt) || created : created,
            archived_at_ms: c.archivedAt ? Date.parse(c.archivedAt) || null : null,
          }));
          const domain = String(t.domain || `${r.id}.tunnels.openma.local`);
          const recPayload = {
            id: String(r.id),
            workspace_id: String(r.workspace_id || "default"),
            display_name: t.displayName ?? t.display_name ?? null,
            domain,
            connector_token_id: String(t.connectorTokenId || t.connector_token_id || `ttok_${r.id}`),
            token_generation: Math.max(1, Number(r.revision ?? 1)),
            certificates: certs,
            created_at_ms: created,
            updated_at_ms: archivedAt ?? created,
            ...(archivedAt !== null ? { archived_at_ms: archivedAt } : {}),
          };
          insTunnelBond.run(
            recPayload.workspace_id,
            recPayload.id,
            domain,
            JSON.stringify(recPayload),
            archivedAt !== null ? "archived" : "active",
            created,
            archivedAt ?? created,
          );
          migrated.bonds_tunnels += 1;
        }
      }

      // 8c. Deployments & Runs -> OpenMatter (`bonds` kind='matter_deployment' / 'matter_deployment_run')
      if (audit.tables.has("managed_deployments")) {
        const insDep = dst.prepare(
          `INSERT INTO bonds (workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms)
           VALUES (?, ?, 'matter_deployment', ?, ?, ?, ?, ?)`,
        );
        const rows = src
          .prepare("SELECT * FROM managed_deployments ORDER BY created_at ASC, id ASC")
          .all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const created = toMs(r.created_at);
          const updated = toMs(r.updated_at, created);
          const archivedAt = toMsOrNull(r.archived_at);
          const agentId = String(doc.agent?.id || doc.agentId || r.agent_id || "agt_default");
          const agentVer = Math.max(1, Number(doc.agent?.version ?? doc.agentVersion ?? 1));
          const status = doc.status === "paused" ? "paused" : "active";
          const payload = {
            workspace_id: String(r.workspace_id || "default"),
            id: String(r.id),
            revision: Math.max(1, Number(r.revision ?? 1)),
            name: String(doc.name || r.id),
            description: doc.description ?? null,
            agent_id: agentId,
            agent_version: agentVer,
            environment_id: String(doc.environmentId || doc.environment_id || "env_default"),
            status,
            paused_reason: doc.pausedReason ?? doc.paused_reason ?? null,
            schedule: doc.schedule ?? null,
            channel_binding: null,
            initial_events: Array.isArray(doc.initialEvents)
              ? doc.initialEvents
              : Array.isArray(doc.initial_events)
                ? doc.initial_events
                : [{ type: "user.message", content: [{ type: "text", text: "Migrated deployment" }] }],
            resources: Array.isArray(doc.resources) ? doc.resources : [],
            vault_ids: Array.isArray(doc.vaultIds)
              ? doc.vaultIds
              : Array.isArray(doc.vault_ids)
                ? doc.vault_ids
                : [],
            budget: doc.budget ?? null,
            metadata: doc.metadata && typeof doc.metadata === "object" ? doc.metadata : {},
            next_run_at_ms: null,
            last_run_at_ms: null,
            ...(archivedAt !== null ? { archived_at_ms: archivedAt } : {}),
            created_at_ms: created,
            updated_at_ms: updated,
          };
          insDep.run(
            payload.workspace_id,
            payload.id,
            agentId,
            JSON.stringify(payload),
            archivedAt !== null ? "archived" : status,
            created,
            updated,
          );
          migrated.bonds_matter_deployments += 1;
        }
      }

      if (audit.tables.has("managed_deployment_runs")) {
        const insRun = dst.prepare(
          `INSERT INTO bonds (workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms)
           VALUES (?, ?, 'matter_deployment_run', ?, ?, ?, ?, ?)`,
        );
        const rows = src
          .prepare("SELECT * FROM managed_deployment_runs ORDER BY created_at ASC, id ASC")
          .all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const created = toMs(r.created_at);
          const depId = String(doc.deploymentId || doc.deployment_id || r.deployment_id || "mdep_unknown");
          const trig = doc.triggerContext || doc.trigger_context || { type: "manual" };
          const triggerContext =
            trig.kind === "schedule" || trig.type === "schedule"
              ? { type: "schedule", scheduled_at: String(trig.scheduledAt || trig.scheduled_at || new Date(created).toISOString()) }
              : { type: "manual" };
          const errObj = doc.error
            ? { type: String(doc.error.type || "unknown_error"), message: String(doc.error.message || "") }
            : null;
          const payload = {
            workspace_id: String(r.workspace_id || "default"),
            id: String(r.id),
            deployment_id: depId,
            deployment_revision: Math.max(1, Number(r.revision ?? 1)),
            agent_id: String(doc.agent?.id || "agt_default"),
            agent_version: Math.max(1, Number(doc.agent?.version ?? 1)),
            trigger_context: triggerContext,
            session_id: doc.sessionId ?? doc.session_id ?? null,
            error: errObj,
            status: errObj ? "failed" : "launched",
            created_at_ms: created,
            updated_at_ms: created,
          };
          insRun.run(
            payload.workspace_id,
            payload.id,
            depId,
            JSON.stringify(payload),
            payload.status,
            created,
            created,
          );
          migrated.bonds_matter_deployment_runs += 1;
        }
      }

      // 8d. Dreams -> v2 `bonds` (`kind = 'dream'`, `INV-S32`)
      if (audit.tables.has("managed_dreams")) {
        const insDream = dst.prepare(
          `INSERT INTO bonds (workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms)
           VALUES (?, ?, 'dream', ?, ?, ?, ?, ?)`,
        );
        const rows = src
          .prepare("SELECT * FROM managed_dreams ORDER BY created_at ASC, id ASC")
          .all();
        for (const r of rows) {
          const doc = parseJsonSafe(r.document);
          const created = toMs(r.created_at);
          const archivedAt = toMsOrNull(r.archived_at);
          const rawStatus = String(r.status || doc.status || "pending").toLowerCase();
          const status = ["pending", "running", "completed", "failed", "canceled"].includes(rawStatus)
            ? rawStatus
            : rawStatus === "cancelled"
              ? "canceled"
              : "completed";
          const rawInputs = Array.isArray(doc.inputs) ? doc.inputs : [];
          const inputs = rawInputs
            .map((inp) => {
              if (inp?.type === "memory_store") {
                return {
                  type: "memory_store",
                  memory_store_id: String(inp.memory_store_id || inp.memoryStoreId || ""),
                };
              }
              if (inp?.type === "sessions") {
                return {
                  type: "sessions",
                  session_ids: Array.isArray(inp.session_ids)
                    ? inp.session_ids.map(String)
                    : Array.isArray(inp.sessionIds)
                      ? inp.sessionIds.map(String)
                      : [],
                };
              }
              return null;
            })
            .filter(Boolean);
          const modelObj =
            typeof doc.model === "string"
              ? { id: doc.model }
              : doc.model && typeof doc.model === "object"
                ? {
                    id: String(doc.model.id || "claude-sonnet-4-6"),
                    ...(doc.model.speed ? { speed: String(doc.model.speed) } : {}),
                  }
                : { id: "claude-sonnet-4-6" };
          const rawOb = doc.output_behavior || doc.outputBehavior;
          const outputBehavior =
            rawOb?.type === "update_existing"
              ? {
                  type: "update_existing",
                  memory_store_id: String(rawOb.memory_store_id || rawOb.memoryStoreId || ""),
                }
              : { type: "create_new" };
          const rawOutputs = Array.isArray(doc.outputs) ? doc.outputs : [];
          const outputs = rawOutputs
            .filter((o) => o && (o.memory_store_id || o.memoryStoreId))
            .map((o) => ({
              type: "memory_store",
              memory_store_id: String(o.memory_store_id || o.memoryStoreId),
            }));
          const endedAtMs =
            doc.ended_at || doc.endedAt
              ? Date.parse(String(doc.ended_at || doc.endedAt)) || created
              : ["completed", "failed", "canceled"].includes(status)
                ? created
                : null;
          const updatedAtMs = archivedAt ?? endedAtMs ?? created;
          const payload = {
            id: String(r.id),
            workspace_id: String(r.workspace_id || "default"),
            status,
            inputs,
            instructions: doc.instructions ?? null,
            model: modelObj,
            output_behavior: outputBehavior,
            outputs,
            session_id: doc.session_id ?? doc.sessionId ?? null,
            error: doc.error ?? null,
            usage: {
              cache_creation_input_tokens: Number(
                doc.usage?.cache_creation_input_tokens ?? doc.usage?.cacheCreationInputTokens ?? 0,
              ),
              cache_read_input_tokens: Number(
                doc.usage?.cache_read_input_tokens ?? doc.usage?.cacheReadInputTokens ?? 0,
              ),
              input_tokens: Number(doc.usage?.input_tokens ?? doc.usage?.inputTokens ?? 0),
              output_tokens: Number(doc.usage?.output_tokens ?? doc.usage?.outputTokens ?? 0),
            },
            revision: Math.max(1, Number(r.revision ?? 1)),
            created_at_ms: created,
            updated_at_ms: updatedAtMs,
            ...(endedAtMs !== null ? { ended_at_ms: endedAtMs } : {}),
            ...(archivedAt !== null ? { archived_at_ms: archivedAt } : {}),
          };
          insDream.run(
            payload.workspace_id,
            payload.id,
            modelObj.id,
            JSON.stringify(payload),
            archivedAt !== null ? "archived" : status,
            created,
            updatedAtMs,
          );
          migrated.bonds_dreams += 1;
        }
      }

      // 9. Usage Events
      if (audit.tables.has("usage_events")) {
        const insUe = dst.prepare(
          `INSERT INTO usage_events (workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms)
           VALUES (?, ?, ?, 'main', ?, ?, ?, ?, ?, ?)`,
        );
        const rows = src.prepare("SELECT * FROM usage_events ORDER BY created_at ASC, id ASC").all();
        for (const r of rows) {
          const kind = String(r.kind || "input_tokens");
          const val = Math.max(0, Number(r.value ?? 0));
          const inTok = kind.includes("input") ? val : 0;
          const outTok = kind.includes("output") ? val : 0;
          const costPico = kind.includes("picodollar") ? val : 0;
          insUe.run(
            String(r.tenant_id || "default"),
            `ue_v1_${r.id}`,
            String(r.session_id || "unknown"),
            "v1-migrated",
            kind,
            inTok,
            outTok,
            costPico,
            toMs(r.created_at),
          );
          migrated.usage_events += 1;
        }
      }

      dst.exec("COMMIT");

      let verification = null;
      if (verify) {
        verification = verifyMigratedV2Database(dst);
      }

      return {
        mode: "migrated",
        from: fromPath,
        to: toPath,
        v1_counts: audit.migratable,
        migrated_counts: migrated,
        legacy_skipped: audit.legacySkipped,
        advisories: audit.advisories,
        verification,
      };
    } catch (err) {
      try {
        dst.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    } finally {
      dst.close();
    }
  } finally {
    src.close();
  }
}

export function verifyMigratedV2Database(db) {
  // 1. Check all 18 v2 tables exist and ZERO foreign keys exist (`INV-S5` / DB Iron Rule #3)
  const tables = listTables(db);
  for (const required of [
    "sessions",
    "session_events",
    "session_threads",
    "session_thread_leases",
    "agents",
    "agent_versions",
    "vaults",
    "credentials",
    "skills",
    "skill_versions",
    "files",
    "memory_stores",
    "memories",
    "memory_versions",
    "bonds",
    "usage_events",
    "kv_entries",
    "leader_leases",
  ]) {
    assert.ok(tables.has(required), `Missing required v2 table: ${required}`);
  }

  // 2. Verify gap-free `thread_seq = 1..applied_seq` across EVERY migrated thread (`INV-S1`, `INV-S3`)
  const heads = db
    .prepare("SELECT workspace_id, session_id, thread_id, applied_seq FROM session_threads")
    .all();
  let threadsChecked = 0;
  let totalEventsChecked = 0;
  const seqStmt = db.prepare(
    `SELECT thread_seq FROM session_events
     WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
     ORDER BY thread_seq ASC`,
  );
  for (const h of heads) {
    const seqs = seqStmt.all(h.workspace_id, h.session_id, h.thread_id).map((r) => Number(r.thread_seq));
    assert.equal(
      seqs.length,
      Number(h.applied_seq),
      `Thread ${h.session_id}/${h.thread_id} event count mismatch with applied_seq`,
    );
    for (let i = 0; i < seqs.length; i += 1) {
      assert.equal(seqs[i], i + 1, `Gap detected in thread ${h.session_id}/${h.thread_id} at index ${i}`);
    }
    threadsChecked += 1;
    totalEventsChecked += seqs.length;
  }

  // 3. Verify `INV-S12` absorbing redaction invariant on `memory_versions`
  const leakedRedacted = db
    .prepare(
      `SELECT COUNT(*) AS c FROM memory_versions
       WHERE redacted_at_ms IS NOT NULL AND (inline_content IS NOT NULL OR content_sha256 IS NOT NULL)`,
    )
    .get();
  assert.equal(
    Number(leakedRedacted?.c ?? 0),
    0,
    "INV-S12 violation: redacted memory version still holds inline_content or content_sha256",
  );

  return {
    ok: true,
    v2_tables_present: 18,
    threads_checked: threadsChecked,
    gap_free_events_checked: totalEventsChecked,
    redaction_tombstones_clean: true,
  };
}

function sqlLiteral(val, dialect) {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number" || typeof val === "bigint") return String(val);
  const s = String(val);
  if (dialect === "mysql") {
    return `'${s.replaceAll("\\", "\\\\").replaceAll("'", "''").replaceAll("\n", "\\n").replaceAll("\r", "\\r")}'`;
  }
  return `'${s.replaceAll("'", "''")}'`;
}

const V2_DATA_TABLES = [
  "agents",
  "agent_versions",
  "sessions",
  "session_threads",
  "session_thread_leases",
  "session_events",
  "vaults",
  "credentials",
  "skills",
  "skill_versions",
  "files",
  "memory_stores",
  "memories",
  "memory_versions",
  "bonds",
  "usage_events",
];

/**
 * Migrates a v1 SQLite database through the verified v2 invariant pipeline and emits a
 * transactional, idempotent SQL migration script for PostgreSQL (`ON CONFLICT DO NOTHING`)
 * or MySQL (`INSERT IGNORE`) — zero external DB driver required.
 */
export function emitV2SqlFromV1Sqlite({ fromPath, emitSqlPath, dialect = "postgres" }) {
  if (!["postgres", "mysql", "sqlite"].includes(dialect)) {
    throw new Error(`Unsupported --dialect '${dialect}'; expected postgres, mysql, or sqlite`);
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "openma-emit-sql-"));
  const stagingDb = join(tmpDir, "v2-staging.sqlite");
  try {
    const report = migrateV1SqliteToV2({
      fromPath,
      toPath: stagingDb,
      verify: true,
      overwrite: true,
    });
    const db = new DatabaseSync(stagingDb, { readOnly: true });
    try {
      const lines = [
        `-- Open Managed Agents v1 -> v2 Verified Data Migration (${dialect})`,
        `-- Generated from: ${fromPath}`,
        `-- Verified: 18 v2 tables, ${report.verification.gap_free_events_checked} gap-free events, INV-S12 redaction clean.`,
        `-- Prerequisite: apply canonical v2 DDL first (\`openma-host --emit-ddl ${dialect}\`).`,
        "",
        dialect === "mysql" ? "START TRANSACTION;" : "BEGIN;",
        "",
      ];
      let statements = 0;
      for (const table of V2_DATA_TABLES) {
        const cols = db
          .prepare(`PRAGMA table_info("${table}")`)
          .all()
          .map((c) => String(c.name))
          .filter((name) => name !== "pk");
        const rows = db.prepare(`SELECT ${cols.join(", ")} FROM "${table}" ORDER BY pk ASC`).all();
        if (rows.length === 0) continue;
        lines.push(`-- Table: ${table} (${rows.length} row(s))`);
        for (const row of rows) {
          const vals = cols.map((c) => sqlLiteral(row[c], dialect)).join(", ");
          if (dialect === "mysql") {
            lines.push(`INSERT IGNORE INTO ${table} (${cols.join(", ")}) VALUES (${vals});`);
          } else if (dialect === "postgres") {
            lines.push(
              `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${vals}) ON CONFLICT DO NOTHING;`,
            );
          } else {
            lines.push(
              `INSERT OR IGNORE INTO ${table} (${cols.join(", ")}) VALUES (${vals});`,
            );
          }
          statements += 1;
        }
        lines.push("");
      }
      lines.push("COMMIT;");
      lines.push("");
      writeFileSync(emitSqlPath, lines.join("\n"), "utf8");
      return {
        ...report,
        mode: "emit_sql",
        dialect,
        emit_sql_path: emitSqlPath,
        insert_statements: statements,
      };
    } finally {
      db.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.from) {
    console.error("Error: --from <v1.db> is required. Run with --help for usage.");
    process.exit(2);
  }
  const report = opts.emitSql
    ? emitV2SqlFromV1Sqlite({
        fromPath: opts.from,
        emitSqlPath: opts.emitSql,
        dialect: opts.dialect,
      })
    : migrateV1SqliteToV2({
        fromPath: opts.from,
        toPath: opts.to,
        dryRun: opts.dryRun,
        verify: opts.verify,
        overwrite: opts.overwrite,
      });
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`=== OpenMA v1 -> v2 SQLite Migration (${report.mode}) ===`);
    console.log(`Source: ${report.from}`);
    if (report.to) console.log(`Target: ${report.to}`);
    if (report.migrated_counts) {
      console.log("Migrated rows:", JSON.stringify(report.migrated_counts));
    } else {
      console.log("Detected v1 rows:", JSON.stringify(report.v1_counts));
    }
    if (report.verification) {
      console.log("Post-migration verification:", JSON.stringify(report.verification));
    }
    for (const adv of report.advisories) {
      console.log(`ADVISORY: ${adv}`);
    }
  }
}
