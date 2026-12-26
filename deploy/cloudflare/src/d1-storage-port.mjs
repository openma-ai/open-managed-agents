/**
 * Cloudflare D1 + `SessionDO` SQLite Shard `KernelStoragePort` implementation (`deploy/cloudflare`),
 * backing the unified Hono `deploy/shared/kernel-app.mjs` HTTP Server Port.
 *
 * ADR 0019 Pareto Split:
 *  - Global D1 (`env.DB`): low-frequency control-plane metadata (agents, sessions, vaults,
 *    credentials, skills, files, memory_stores, memories, memory_versions, bonds, usage_events, kv_entries)
 *  - Per-Session `SessionDO` SQLite Shard (`hot-store.mjs`): linear-scaling hot EventLog tables
 *    (`session_events`, `session_threads`, `session_thread_leases`), with `OPENMA_CF_HOT_STORE=d1` fallback.
 *
 * Iron rules: zero foreign keys, zero `FOR UPDATE`, zero `changes()` overflow hacks,
 * zero physical `pk` in domain logic or ordering.
 */

import { createSessionHotStore } from "./hot-store.mjs";
import { KernelHttpError } from "./kernel-app.mjs";

const KERNEL_BLOB_KV_NAMESPACE = "kernel_blob";
const KERNEL_BLOB_KV_TTL_MS = 315_360_000_000;

function isSqliteUniqueViolation(err) {
  const msg = String(err?.message || err || "");
  return msg.includes("UNIQUE constraint failed") || msg.includes("SQLITE_CONSTRAINT");
}

export function createD1StoragePort(env) {
  const db = env.DB;

  return {
    async createAgent(rec) {
      await db.batch([
        db
          .prepare(
            "INSERT INTO agents (workspace_id, agent_id, name, latest_version, archived_at_ms, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, NULL, ?, ?)",
          )
          .bind(rec.workspace_id, rec.agent_id, rec.name, rec.version, rec.created_at_ms, rec.updated_at_ms),
        db
          .prepare(
            "INSERT INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            rec.workspace_id,
            rec.agent_id,
            rec.version,
            rec.provider,
            rec.model,
            rec.harness,
            JSON.stringify(rec.spec ?? {}),
            rec.created_at_ms,
          ),
      ]);
      return rec;
    },

    async listAgents(workspaceId) {
      const { results } = await db
        .prepare(
          "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version AS version, v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms FROM agents a JOIN agent_versions v ON a.workspace_id = v.workspace_id AND a.agent_id = v.agent_id AND a.latest_version = v.version WHERE a.workspace_id = ? ORDER BY a.created_at_ms DESC, a.agent_id DESC",
        )
        .bind(workspaceId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        agent_id: r.agent_id,
        name: r.name,
        version: Number(r.version),
        provider: r.provider,
        model: r.model,
        harness: r.harness,
        spec: JSON.parse(r.spec_json || "{}"),
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async createSession({ workspace_id, session_id, agent_id, agent_version, config, now_ms }) {
      const agt = await db
        .prepare("SELECT agent_id, latest_version FROM agents WHERE workspace_id = ? AND agent_id = ?")
        .bind(workspace_id, agent_id)
        .first();
      if (!agt) {
        throw new KernelHttpError(404, "agent_not_found", `agent '${agent_id}' not found`);
      }
      const ver = agent_version ?? Number(agt.latest_version);
      await db
        .prepare(
          "INSERT INTO sessions (workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, 'idle', ?, ?)",
        )
        .bind(workspace_id, session_id, agt.agent_id, ver, JSON.stringify(config ?? {}), now_ms, now_ms)
        .run();
      return {
        workspace_id,
        session_id,
        agent_id: agt.agent_id,
        agent_version: ver,
        config: config ?? {},
        status: "idle",
        created_at_ms: now_ms,
        updated_at_ms: now_ms,
      };
    },

    async listSessions(workspaceId) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms FROM sessions WHERE workspace_id = ? ORDER BY created_at_ms DESC, session_id DESC",
        )
        .bind(workspaceId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        session_id: r.session_id,
        agent_id: r.agent_id,
        agent_version: Number(r.agent_version),
        config: JSON.parse(r.config_json || "{}"),
        status: r.status,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async sessionExists(workspaceId, sessionId) {
      const row = await db
        .prepare("SELECT session_id FROM sessions WHERE workspace_id = ? AND session_id = ?")
        .bind(workspaceId, sessionId)
        .first();
      return Boolean(row);
    },

    async listBonds(workspaceId) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms FROM bonds WHERE workspace_id = ? ORDER BY created_at_ms DESC, bond_id DESC",
        )
        .bind(workspaceId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        bond_id: r.bond_id,
        kind: r.kind,
        endpoint: r.endpoint,
        config: JSON.parse(r.config_json || "{}"),
        status: r.status,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async listUsageEvents(workspaceId, sessionId) {
      const { results } = sessionId
        ? await db
            .prepare(
              "SELECT workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms FROM usage_events WHERE workspace_id = ? AND session_id = ? ORDER BY created_at_ms DESC, usage_event_id DESC LIMIT 100",
            )
            .bind(workspaceId, sessionId)
            .all()
        : await db
            .prepare(
              "SELECT workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms FROM usage_events WHERE workspace_id = ? ORDER BY created_at_ms DESC, usage_event_id DESC LIMIT 100",
            )
            .bind(workspaceId)
            .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        usage_event_id: r.usage_event_id,
        session_id: r.session_id,
        thread_id: r.thread_id,
        provider: r.provider,
        model: r.model,
        input_tokens: Number(r.input_tokens),
        output_tokens: Number(r.output_tokens),
        cost_picodollars: Number(r.cost_picodollars),
        created_at_ms: Number(r.created_at_ms),
      }));
    },

    async createVault(rec) {
      try {
        await db
          .prepare(
            "INSERT INTO vaults (workspace_id, vault_id, name, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?)",
          )
          .bind(rec.workspace_id, rec.vault_id, rec.name, rec.created_at_ms, rec.updated_at_ms)
          .run();
      } catch (err) {
        if (isSqliteUniqueViolation(err)) {
          throw new KernelHttpError(409, "conflict", `vault '${rec.vault_id}' already exists`);
        }
        throw err;
      }
      return rec;
    },

    async listVaults(workspaceId) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, vault_id, name, created_at_ms, updated_at_ms FROM vaults WHERE workspace_id = ? ORDER BY created_at_ms DESC, vault_id DESC",
        )
        .bind(workspaceId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        vault_id: r.vault_id,
        name: r.name,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async vaultExists(workspaceId, vaultId) {
      const row = await db
        .prepare("SELECT vault_id FROM vaults WHERE workspace_id = ? AND vault_id = ?")
        .bind(workspaceId, vaultId)
        .first();
      return Boolean(row);
    },

    async listCredentials(workspaceId, vaultId) {
      // Strictly projects summary columns only — NEVER selects or returns `ciphertext`.
      const { results } = await db
        .prepare(
          "SELECT workspace_id, vault_id, credential_id, kind, display_name, created_at_ms, updated_at_ms FROM credentials WHERE workspace_id = ? AND vault_id = ? ORDER BY created_at_ms DESC, credential_id DESC",
        )
        .bind(workspaceId, vaultId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        vault_id: r.vault_id,
        credential_id: r.credential_id,
        kind: r.kind,
        display_name: r.display_name,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async upsertCredential({ workspace_id, vault_id, credential_id, kind, display_name, ciphertext, now_ms }) {
      const existing = await db
        .prepare(
          "SELECT created_at_ms FROM credentials WHERE workspace_id = ? AND vault_id = ? AND credential_id = ?",
        )
        .bind(workspace_id, vault_id, credential_id)
        .first();
      const createdAt = existing ? Number(existing.created_at_ms) : now_ms;
      const wasRotation = Boolean(existing);
      await db
        .prepare(
          `INSERT INTO credentials (workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (workspace_id, vault_id, credential_id) DO UPDATE
             SET kind = excluded.kind,
                 display_name = excluded.display_name,
                 ciphertext = excluded.ciphertext,
                 updated_at_ms = excluded.updated_at_ms`,
        )
        .bind(workspace_id, vault_id, credential_id, kind, display_name, ciphertext, createdAt, now_ms)
        .run();
      return {
        wasRotation,
        summary: {
          workspace_id,
          vault_id,
          credential_id,
          kind,
          display_name,
          created_at_ms: createdAt,
          updated_at_ms: now_ms,
        },
      };
    },

    async deleteCredential(workspaceId, vaultId, credentialId) {
      const res = await db
        .prepare("DELETE FROM credentials WHERE workspace_id = ? AND vault_id = ? AND credential_id = ?")
        .bind(workspaceId, vaultId, credentialId)
        .run();
      return Number(res?.meta?.changes ?? 0) > 0;
    },

    async upsertSkillVersion({ workspace_id, skill_id, name, blob_key, sha256, now_ms }) {
      const existing = await db
        .prepare("SELECT skill_id, latest_version, created_at_ms FROM skills WHERE workspace_id = ? AND skill_id = ?")
        .bind(workspace_id, skill_id)
        .first();
      let nextVer = 1;
      let createdAt = now_ms;
      if (!existing) {
        try {
          await db.batch([
            db
              .prepare(
                "INSERT INTO skills (workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 1, ?, ?)",
              )
              .bind(workspace_id, skill_id, name, now_ms, now_ms),
            db
              .prepare(
                "INSERT INTO skill_versions (workspace_id, skill_id, version, blob_key, sha256, created_at_ms) VALUES (?, ?, 1, ?, ?, ?)",
              )
              .bind(workspace_id, skill_id, blob_key, sha256, now_ms),
          ]);
        } catch (err) {
          if (isSqliteUniqueViolation(err)) {
            throw new KernelHttpError(409, "cas_conflict", "CAS_CONFLICT: concurrent skill creation");
          }
          throw err;
        }
      } else {
        const curVer = Number(existing.latest_version);
        nextVer = curVer + 1;
        createdAt = Number(existing.created_at_ms);
        // Atomic D1 batch: `skill_versions` UNIQUE(workspace_id, skill_id, version) rejects any
        // concurrent race without `FOR UPDATE` or `changes()` overflow hacks!
        try {
          const [updRes] = await db.batch([
            db
              .prepare(
                "UPDATE skills SET name = ?, latest_version = ?, updated_at_ms = ? WHERE workspace_id = ? AND skill_id = ? AND latest_version = ?",
              )
              .bind(name, nextVer, now_ms, workspace_id, skill_id, curVer),
            db
              .prepare(
                "INSERT INTO skill_versions (workspace_id, skill_id, version, blob_key, sha256, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
              )
              .bind(workspace_id, skill_id, nextVer, blob_key, sha256, now_ms),
          ]);
          if (Number(updRes?.meta?.changes ?? 1) === 0) {
            throw new KernelHttpError(409, "cas_conflict", "CAS_CONFLICT: concurrent skill version update");
          }
        } catch (err) {
          if (err instanceof KernelHttpError) throw err;
          if (isSqliteUniqueViolation(err)) {
            throw new KernelHttpError(409, "cas_conflict", "CAS_CONFLICT: concurrent skill version update");
          }
          throw err;
        }
      }
      return {
        skill: {
          workspace_id,
          skill_id,
          name,
          latest_version: nextVer,
          created_at_ms: createdAt,
          updated_at_ms: now_ms,
        },
        version: {
          workspace_id,
          skill_id,
          version: nextVer,
          blob_key,
          sha256,
          created_at_ms: now_ms,
        },
      };
    },

    async listSkills(workspaceId) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms FROM skills WHERE workspace_id = ? ORDER BY created_at_ms DESC, skill_id DESC",
        )
        .bind(workspaceId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        skill_id: r.skill_id,
        name: r.name,
        latest_version: Number(r.latest_version),
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async listSkillVersions(workspaceId, skillId) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, skill_id, version, blob_key, sha256, created_at_ms FROM skill_versions WHERE workspace_id = ? AND skill_id = ? ORDER BY version DESC",
        )
        .bind(workspaceId, skillId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        skill_id: r.skill_id,
        version: Number(r.version),
        blob_key: r.blob_key,
        sha256: r.sha256,
        created_at_ms: Number(r.created_at_ms),
      }));
    },

    async createFile(rec) {
      try {
        await db
          .prepare(
            "INSERT INTO files (workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            rec.workspace_id,
            rec.file_id,
            rec.filename,
            rec.mime_type,
            rec.size_bytes,
            rec.blob_key,
            rec.sha256,
            rec.created_at_ms,
          )
          .run();
      } catch (err) {
        if (isSqliteUniqueViolation(err)) {
          throw new KernelHttpError(409, "conflict", `file '${rec.file_id}' already exists`);
        }
        throw err;
      }
      return rec;
    },

    async listFiles(workspaceId) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms FROM files WHERE workspace_id = ? ORDER BY created_at_ms DESC, file_id DESC",
        )
        .bind(workspaceId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        file_id: r.file_id,
        filename: r.filename,
        mime_type: r.mime_type,
        size_bytes: Number(r.size_bytes),
        blob_key: r.blob_key,
        sha256: r.sha256,
        created_at_ms: Number(r.created_at_ms),
      }));
    },

    async getFile(workspaceId, fileId) {
      const r = await db
        .prepare(
          "SELECT workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms FROM files WHERE workspace_id = ? AND file_id = ?",
        )
        .bind(workspaceId, fileId)
        .first();
      if (!r) return null;
      return {
        workspace_id: r.workspace_id,
        file_id: r.file_id,
        filename: r.filename,
        mime_type: r.mime_type,
        size_bytes: Number(r.size_bytes),
        blob_key: r.blob_key,
        sha256: r.sha256,
        created_at_ms: Number(r.created_at_ms),
      };
    },

    async createMemoryStore(rec) {
      try {
        await db
          .prepare(
            "INSERT INTO memory_stores (workspace_id, store_id, name, description, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .bind(
            rec.workspace_id,
            rec.store_id,
            rec.name,
            rec.description,
            rec.created_at_ms,
            rec.updated_at_ms,
          )
          .run();
      } catch (err) {
        if (isSqliteUniqueViolation(err)) {
          throw new KernelHttpError(409, "conflict", `memory store '${rec.store_id}' already exists`);
        }
        throw err;
      }
      return rec;
    },

    async listMemoryStores(workspaceId) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, store_id, name, description, created_at_ms, updated_at_ms FROM memory_stores WHERE workspace_id = ? ORDER BY created_at_ms DESC, store_id DESC",
        )
        .bind(workspaceId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        store_id: r.store_id,
        name: r.name,
        description: r.description ?? null,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async memoryStoreExists(workspaceId, storeId) {
      const row = await db
        .prepare("SELECT store_id FROM memory_stores WHERE workspace_id = ? AND store_id = ?")
        .bind(workspaceId, storeId)
        .first();
      return Boolean(row);
    },

    async writeMemoryCas({
      workspace_id,
      store_id,
      candidate_memory_id,
      version_id,
      path,
      content,
      content_sha256,
      size_bytes,
      expected_version,
      now_ms,
    }) {
      const existing = await db
        .prepare("SELECT memory_id, version FROM memories WHERE workspace_id = ? AND store_id = ? AND path = ?")
        .bind(workspace_id, store_id, path)
        .first();
      let memoryId = candidate_memory_id;
      let nextVer = 1;
      if (!existing) {
        if (expected_version !== null && expected_version !== 0) {
          throw new KernelHttpError(
            409,
            "cas_conflict",
            `CAS_CONFLICT: expected version ${expected_version}, actual 0`,
          );
        }
        try {
          await db.batch([
            db
              .prepare(
                "INSERT INTO memories (workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
              )
              .bind(workspace_id, store_id, memoryId, path, content_sha256, size_bytes, now_ms),
            db
              .prepare(
                "INSERT INTO memory_versions (workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms) VALUES (?, ?, ?, ?, 1, ?, ?, NULL, ?)",
              )
              .bind(workspace_id, store_id, memoryId, version_id, content_sha256, content, now_ms),
          ]);
        } catch (err) {
          if (isSqliteUniqueViolation(err)) {
            throw new KernelHttpError(409, "cas_conflict", "CAS_CONFLICT: concurrent memory creation");
          }
          throw err;
        }
      } else {
        const curVer = Number(existing.version);
        if (expected_version !== null && expected_version !== curVer) {
          throw new KernelHttpError(
            409,
            "cas_conflict",
            `CAS_CONFLICT: expected version ${expected_version}, actual ${curVer}`,
          );
        }
        memoryId = existing.memory_id;
        nextVer = curVer + 1;
        // Standard SQLite/D1 NOT NULL subquery version guard (atomic rollback on concurrent CAS race!)
        try {
          await db.batch([
            db
              .prepare(
                `UPDATE memories
                 SET content_sha256 = (SELECT CASE WHEN version = ? THEN ? ELSE NULL END),
                     size_bytes = ?,
                     version = ?,
                     updated_at_ms = ?
                 WHERE workspace_id = ? AND store_id = ? AND memory_id = ?`,
              )
              .bind(curVer, content_sha256, size_bytes, nextVer, now_ms, workspace_id, store_id, memoryId),
            db
              .prepare(
                "INSERT INTO memory_versions (workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)",
              )
              .bind(workspace_id, store_id, memoryId, version_id, nextVer, content_sha256, content, now_ms),
          ]);
        } catch (err) {
          throw new KernelHttpError(
            409,
            "cas_conflict",
            `CAS_CONFLICT: concurrent memory update (${String(err?.message || err)})`,
          );
        }
      }
      return {
        memory: {
          workspace_id,
          store_id,
          memory_id: memoryId,
          path,
          content_sha256,
          size_bytes,
          version: nextVer,
          updated_at_ms: now_ms,
        },
        version: {
          workspace_id,
          store_id,
          memory_id: memoryId,
          version_id,
          version: nextVer,
          content_sha256,
          inline_content: content,
          redacted_at_ms: null,
          created_at_ms: now_ms,
        },
      };
    },

    async getMemoryByPath(workspaceId, storeId, normPath) {
      const m = await db
        .prepare(
          "SELECT workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms FROM memories WHERE workspace_id = ? AND store_id = ? AND path = ?",
        )
        .bind(workspaceId, storeId, normPath)
        .first();
      if (!m) return null;
      const v = await db
        .prepare(
          "SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms FROM memory_versions WHERE workspace_id = ? AND store_id = ? AND memory_id = ? AND version = ?",
        )
        .bind(workspaceId, storeId, m.memory_id, Number(m.version))
        .first();
      return {
        memory: {
          workspace_id: m.workspace_id,
          store_id: m.store_id,
          memory_id: m.memory_id,
          path: m.path,
          content_sha256: m.content_sha256,
          size_bytes: Number(m.size_bytes),
          version: Number(m.version),
          updated_at_ms: Number(m.updated_at_ms),
        },
        head_version: v
          ? {
              workspace_id: v.workspace_id,
              store_id: v.store_id,
              memory_id: v.memory_id,
              version_id: v.version_id,
              version: Number(v.version),
              content_sha256: v.content_sha256 ?? null,
              inline_content: v.inline_content ?? null,
              redacted_at_ms:
                v.redacted_at_ms !== null && v.redacted_at_ms !== undefined
                  ? Number(v.redacted_at_ms)
                  : null,
              created_at_ms: Number(v.created_at_ms),
            }
          : null,
      };
    },

    async listMemories(workspaceId, storeId) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms FROM memories WHERE workspace_id = ? AND store_id = ? ORDER BY path ASC",
        )
        .bind(workspaceId, storeId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        store_id: r.store_id,
        memory_id: r.memory_id,
        path: r.path,
        content_sha256: r.content_sha256,
        size_bytes: Number(r.size_bytes),
        version: Number(r.version),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async listMemoryVersions(workspaceId, storeId, memoryId) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms FROM memory_versions WHERE workspace_id = ? AND store_id = ? AND memory_id = ? ORDER BY version DESC",
        )
        .bind(workspaceId, storeId, memoryId)
        .all();
      return (results ?? []).map((v) => ({
        workspace_id: v.workspace_id,
        store_id: v.store_id,
        memory_id: v.memory_id,
        version_id: v.version_id,
        version: Number(v.version),
        content_sha256: v.content_sha256 ?? null,
        inline_content: v.inline_content ?? null,
        redacted_at_ms:
          v.redacted_at_ms !== null && v.redacted_at_ms !== undefined
            ? Number(v.redacted_at_ms)
            : null,
        created_at_ms: Number(v.created_at_ms),
      }));
    },

    async redactMemoryVersion(workspaceId, storeId, versionId, nowMs) {
      await db
        .prepare(
          `UPDATE memory_versions
           SET content_sha256 = NULL,
               inline_content = NULL,
               redacted_at_ms = COALESCE(redacted_at_ms, ?)
           WHERE workspace_id = ? AND store_id = ? AND version_id = ?`,
        )
        .bind(nowMs, workspaceId, storeId, versionId)
        .run();
      const v = await db
        .prepare(
          "SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms FROM memory_versions WHERE workspace_id = ? AND store_id = ? AND version_id = ?",
        )
        .bind(workspaceId, storeId, versionId)
        .first();
      if (!v) return null;
      return {
        workspace_id: v.workspace_id,
        store_id: v.store_id,
        memory_id: v.memory_id,
        version_id: v.version_id,
        version: Number(v.version),
        content_sha256: v.content_sha256 ?? null,
        inline_content: v.inline_content ?? null,
        redacted_at_ms:
          v.redacted_at_ms !== null && v.redacted_at_ms !== undefined
            ? Number(v.redacted_at_ms)
            : null,
        created_at_ms: Number(v.created_at_ms),
      };
    },

    async putKvBlob(workspaceId, kind, sha, content, nowMs) {
      const kvKey = `${workspaceId}:${kind}:${sha}`;
      await db
        .prepare(
          `INSERT INTO kv_entries (namespace, entry_key, value_json, expires_at_ms)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (namespace, entry_key) DO UPDATE
             SET value_json = excluded.value_json,
                 expires_at_ms = excluded.expires_at_ms`,
        )
        .bind(KERNEL_BLOB_KV_NAMESPACE, kvKey, JSON.stringify({ content }), nowMs + KERNEL_BLOB_KV_TTL_MS)
        .run();
    },

    async getKvBlob(workspaceId, kind, sha) {
      const kvKey = `${workspaceId}:${kind}:${sha}`;
      const row = await db
        .prepare("SELECT value_json FROM kv_entries WHERE namespace = ? AND entry_key = ?")
        .bind(KERNEL_BLOB_KV_NAMESPACE, kvKey)
        .first();
      const raw = row?.value_json;
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        return typeof parsed?.content === "string" ? parsed.content : null;
      } catch {
        return null;
      }
    },

    forSession(workspaceId, sessionId) {
      return createSessionHotStore(env, workspaceId, sessionId);
    },
  };
}
