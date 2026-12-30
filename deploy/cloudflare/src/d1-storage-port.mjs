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

    async getAgent(workspaceId, agentId) {
      const r = await db
        .prepare(
          "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version AS version, a.archived_at_ms, v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms FROM agents a JOIN agent_versions v ON a.workspace_id = v.workspace_id AND a.agent_id = v.agent_id AND a.latest_version = v.version WHERE a.workspace_id = ? AND a.agent_id = ?",
        )
        .bind(workspaceId, agentId)
        .first();
      if (!r) return null;
      return {
        workspace_id: r.workspace_id,
        agent_id: r.agent_id,
        name: r.name,
        version: Number(r.version),
        provider: r.provider,
        model: r.model,
        harness: r.harness,
        spec: JSON.parse(r.spec_json || "{}"),
        archived_at_ms: r.archived_at_ms != null ? Number(r.archived_at_ms) : null,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      };
    },

    async listAgents(workspaceId) {
      const { results } = await db
        .prepare(
          "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version AS version, a.archived_at_ms, v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms FROM agents a JOIN agent_versions v ON a.workspace_id = v.workspace_id AND a.agent_id = v.agent_id AND a.latest_version = v.version WHERE a.workspace_id = ? ORDER BY a.created_at_ms DESC, a.agent_id DESC",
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
        archived_at_ms: r.archived_at_ms != null ? Number(r.archived_at_ms) : null,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async updateAgent(workspaceId, agentId, patch, nowMs) {
      const cur = await this.getAgent(workspaceId, agentId);
      if (!cur) return null;
      const nextVer = cur.version + 1;
      const nextName = patch.name ?? cur.name;
      const nextProvider = patch.provider ?? cur.provider;
      const nextModel = patch.model ?? cur.model;
      const nextHarness = patch.harness ?? cur.harness;
      const nextSpec = patch.spec !== undefined ? patch.spec : cur.spec;
      try {
        await db.batch([
          db
            .prepare(
              "UPDATE agents SET name = ?, latest_version = ?, updated_at_ms = ? WHERE workspace_id = ? AND agent_id = ? AND latest_version = ?",
            )
            .bind(nextName, nextVer, nowMs, workspaceId, agentId, cur.version),
          db
            .prepare(
              "INSERT INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(workspaceId, agentId, nextVer, nextProvider, nextModel, nextHarness, JSON.stringify(nextSpec ?? {}), nowMs),
        ]);
      } catch (err) {
        if (isSqliteUniqueViolation(err)) {
          throw new KernelHttpError(409, "cas_conflict", "concurrent agent version update");
        }
        throw err;
      }
      return {
        ...cur,
        name: nextName,
        version: nextVer,
        provider: nextProvider,
        model: nextModel,
        harness: nextHarness,
        spec: nextSpec ?? {},
        updated_at_ms: nowMs,
      };
    },

    async listAgentVersions(workspaceId, agentId) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms FROM agent_versions WHERE workspace_id = ? AND agent_id = ? ORDER BY version ASC",
        )
        .bind(workspaceId, agentId)
        .all();
      return (results ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        agent_id: r.agent_id,
        version: Number(r.version),
        provider: r.provider,
        model: r.model,
        harness: r.harness,
        spec: JSON.parse(r.spec_json || "{}"),
        created_at_ms: Number(r.created_at_ms),
      }));
    },

    async archiveAgent(workspaceId, agentId, nowMs) {
      await db
        .prepare(
          "UPDATE agents SET archived_at_ms = COALESCE(archived_at_ms, ?), updated_at_ms = ? WHERE workspace_id = ? AND agent_id = ?",
        )
        .bind(nowMs, nowMs, workspaceId, agentId)
        .run();
      return this.getAgent(workspaceId, agentId);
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

    async getSession(workspaceId, sessionId) {
      const r = await db
        .prepare(
          "SELECT workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms FROM sessions WHERE workspace_id = ? AND session_id = ?",
        )
        .bind(workspaceId, sessionId)
        .first();
      if (!r) return null;
      return {
        workspace_id: r.workspace_id,
        session_id: r.session_id,
        agent_id: r.agent_id,
        agent_version: Number(r.agent_version),
        config: JSON.parse(r.config_json || "{}"),
        status: r.status,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      };
    },

    async updateSession(workspaceId, sessionId, config, nowMs) {
      const res = await db
        .prepare("UPDATE sessions SET config_json = ?, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ?")
        .bind(JSON.stringify(config ?? {}), nowMs, workspaceId, sessionId)
        .run();
      if (Number(res?.meta?.changes ?? 0) === 0) return null;
      return this.getSession(workspaceId, sessionId);
    },

    async archiveSession(workspaceId, sessionId, nowMs) {
      const res = await db
        .prepare("UPDATE sessions SET status = 'archived', updated_at_ms = ? WHERE workspace_id = ? AND session_id = ?")
        .bind(nowMs, workspaceId, sessionId)
        .run();
      if (Number(res?.meta?.changes ?? 0) === 0) return null;
      return this.getSession(workspaceId, sessionId);
    },

    async deleteSession(workspaceId, sessionId) {
      const results = await db.batch([
        db.prepare("DELETE FROM session_events WHERE workspace_id = ? AND session_id = ?").bind(workspaceId, sessionId),
        db.prepare("DELETE FROM session_thread_leases WHERE workspace_id = ? AND session_id = ?").bind(workspaceId, sessionId),
        db.prepare("DELETE FROM session_threads WHERE workspace_id = ? AND session_id = ?").bind(workspaceId, sessionId),
        db.prepare("DELETE FROM sessions WHERE workspace_id = ? AND session_id = ?").bind(workspaceId, sessionId),
      ]);
      return Number(results[3]?.meta?.changes ?? 0) > 0;
    },

    async sessionExists(workspaceId, sessionId) {
      const row = await db
        .prepare("SELECT session_id FROM sessions WHERE workspace_id = ? AND session_id = ?")
        .bind(workspaceId, sessionId)
        .first();
      return Boolean(row);
    },

    async upsertBond(rec) {
      await db
        .prepare(
          `INSERT INTO bonds (workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (workspace_id, bond_id) DO UPDATE
             SET kind = excluded.kind,
                 endpoint = excluded.endpoint,
                 config_json = excluded.config_json,
                 status = excluded.status,
                 updated_at_ms = excluded.updated_at_ms`,
        )
        .bind(rec.workspace_id, rec.bond_id, rec.kind, rec.endpoint, JSON.stringify(rec.config ?? {}), rec.status, rec.created_at_ms, rec.updated_at_ms)
        .run();
      return rec;
    },

    async getBond(workspaceId, bondId) {
      const r = await db
        .prepare(
          "SELECT workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms FROM bonds WHERE workspace_id = ? AND bond_id = ?",
        )
        .bind(workspaceId, bondId)
        .first();
      if (!r) return null;
      return {
        workspace_id: r.workspace_id,
        bond_id: r.bond_id,
        kind: r.kind,
        endpoint: r.endpoint,
        config: JSON.parse(r.config_json || "{}"),
        status: r.status,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      };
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

    async deleteBond(workspaceId, bondId) {
      const res = await db
        .prepare("DELETE FROM bonds WHERE workspace_id = ? AND bond_id = ?")
        .bind(workspaceId, bondId)
        .run();
      return Number(res?.meta?.changes ?? 0) > 0;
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

    async getVault(workspaceId, vaultId) {
      const r = await db
        .prepare("SELECT workspace_id, vault_id, name, created_at_ms, updated_at_ms FROM vaults WHERE workspace_id = ? AND vault_id = ?")
        .bind(workspaceId, vaultId)
        .first();
      if (!r) return null;
      return {
        workspace_id: r.workspace_id,
        vault_id: r.vault_id,
        name: r.name,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      };
    },

    async updateVault(workspaceId, vaultId, name, nowMs) {
      const res = await db
        .prepare("UPDATE vaults SET name = ?, updated_at_ms = ? WHERE workspace_id = ? AND vault_id = ?")
        .bind(name, nowMs, workspaceId, vaultId)
        .run();
      if (Number(res?.meta?.changes ?? 0) === 0) return null;
      return this.getVault(workspaceId, vaultId);
    },

    async deleteVault(workspaceId, vaultId) {
      const results = await db.batch([
        db.prepare("DELETE FROM credentials WHERE workspace_id = ? AND vault_id = ?").bind(workspaceId, vaultId),
        db.prepare("DELETE FROM vaults WHERE workspace_id = ? AND vault_id = ?").bind(workspaceId, vaultId),
      ]);
      return Number(results[1]?.meta?.changes ?? 0) > 0;
    },

    async vaultExists(workspaceId, vaultId) {
      const row = await db
        .prepare("SELECT vault_id FROM vaults WHERE workspace_id = ? AND vault_id = ?")
        .bind(workspaceId, vaultId)
        .first();
      return Boolean(row);
    },

    async getCredential(workspaceId, vaultId, credentialId) {
      const r = await db
        .prepare("SELECT workspace_id, vault_id, credential_id, kind, display_name, created_at_ms, updated_at_ms FROM credentials WHERE workspace_id = ? AND vault_id = ? AND credential_id = ?")
        .bind(workspaceId, vaultId, credentialId)
        .first();
      if (!r) return null;
      return {
        workspace_id: r.workspace_id,
        vault_id: r.vault_id,
        credential_id: r.credential_id,
        kind: r.kind,
        display_name: r.display_name,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      };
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

    async getSkill(workspaceId, skillId) {
      const r = await db
        .prepare("SELECT workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms FROM skills WHERE workspace_id = ? AND skill_id = ?")
        .bind(workspaceId, skillId)
        .first();
      if (!r) return null;
      return {
        workspace_id: r.workspace_id,
        skill_id: r.skill_id,
        name: r.name,
        latest_version: Number(r.latest_version),
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      };
    },

    async deleteSkill(workspaceId, skillId) {
      const results = await db.batch([
        db.prepare("DELETE FROM skill_versions WHERE workspace_id = ? AND skill_id = ?").bind(workspaceId, skillId),
        db.prepare("DELETE FROM skills WHERE workspace_id = ? AND skill_id = ?").bind(workspaceId, skillId),
      ]);
      return Number(results[1]?.meta?.changes ?? 0) > 0;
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

    async getSkillVersion(workspaceId, skillId, version) {
      const r = await db
        .prepare("SELECT workspace_id, skill_id, version, blob_key, sha256, created_at_ms FROM skill_versions WHERE workspace_id = ? AND skill_id = ? AND version = ?")
        .bind(workspaceId, skillId, Number(version))
        .first();
      if (!r) return null;
      return {
        workspace_id: r.workspace_id,
        skill_id: r.skill_id,
        version: Number(r.version),
        blob_key: r.blob_key,
        sha256: r.sha256,
        created_at_ms: Number(r.created_at_ms),
      };
    },

    async deleteSkillVersion(workspaceId, skillId, version) {
      const res = await db
        .prepare("DELETE FROM skill_versions WHERE workspace_id = ? AND skill_id = ? AND version = ?")
        .bind(workspaceId, skillId, Number(version))
        .run();
      return Number(res?.meta?.changes ?? 0) > 0;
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

    async deleteFile(workspaceId, fileId) {
      const res = await db
        .prepare("DELETE FROM files WHERE workspace_id = ? AND file_id = ?")
        .bind(workspaceId, fileId)
        .run();
      return Number(res?.meta?.changes ?? 0) > 0;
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

    async getMemoryStore(workspaceId, storeId) {
      const r = await db
        .prepare("SELECT workspace_id, store_id, name, description, created_at_ms, updated_at_ms FROM memory_stores WHERE workspace_id = ? AND store_id = ?")
        .bind(workspaceId, storeId)
        .first();
      if (!r) return null;
      return {
        workspace_id: r.workspace_id,
        store_id: r.store_id,
        name: r.name,
        description: r.description ?? null,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      };
    },

    async updateMemoryStore(workspaceId, storeId, patch, nowMs) {
      const cur = await this.getMemoryStore(workspaceId, storeId);
      if (!cur) return null;
      const nextName = patch.name ?? cur.name;
      const nextDesc = patch.description !== undefined ? patch.description : cur.description;
      await db
        .prepare("UPDATE memory_stores SET name = ?, description = ?, updated_at_ms = ? WHERE workspace_id = ? AND store_id = ?")
        .bind(nextName, nextDesc, nowMs, workspaceId, storeId)
        .run();
      return { ...cur, name: nextName, description: nextDesc, updated_at_ms: nowMs };
    },

    async deleteMemoryStore(workspaceId, storeId) {
      const results = await db.batch([
        db.prepare("DELETE FROM memory_versions WHERE workspace_id = ? AND store_id = ?").bind(workspaceId, storeId),
        db.prepare("DELETE FROM memories WHERE workspace_id = ? AND store_id = ?").bind(workspaceId, storeId),
        db.prepare("DELETE FROM memory_stores WHERE workspace_id = ? AND store_id = ?").bind(workspaceId, storeId),
      ]);
      return Number(results[2]?.meta?.changes ?? 0) > 0;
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

    async getMemoryById(workspaceId, storeId, memoryId) {
      const m = await db
        .prepare("SELECT workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms FROM memories WHERE workspace_id = ? AND store_id = ? AND memory_id = ?")
        .bind(workspaceId, storeId, memoryId)
        .first();
      if (!m) return null;
      const v = await db
        .prepare("SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms FROM memory_versions WHERE workspace_id = ? AND store_id = ? AND memory_id = ? AND version = ?")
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
              redacted_at_ms: v.redacted_at_ms != null ? Number(v.redacted_at_ms) : null,
              created_at_ms: Number(v.created_at_ms),
            }
          : null,
      };
    },

    async deleteMemory(workspaceId, storeId, memoryId) {
      const results = await db.batch([
        db.prepare("DELETE FROM memory_versions WHERE workspace_id = ? AND store_id = ? AND memory_id = ?").bind(workspaceId, storeId, memoryId),
        db.prepare("DELETE FROM memories WHERE workspace_id = ? AND store_id = ? AND memory_id = ?").bind(workspaceId, storeId, memoryId),
      ]);
      return Number(results[1]?.meta?.changes ?? 0) > 0;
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

    // Outer HTTP Idempotency store (`http_idempotency`, strictly outside 16+2 Pure Kernel, `INV-S25`).
    idempotency: (() => {
      let ensured = false;
      const IDEM_TTL_MS = 86_400_000;
      const ensureTable = async () => {
        if (ensured) return;
        await db
          .prepare(
            `CREATE TABLE IF NOT EXISTS http_idempotency (
              pk INTEGER PRIMARY KEY AUTOINCREMENT,
              workspace_id TEXT NOT NULL,
              method TEXT NOT NULL,
              path TEXT NOT NULL,
              idem_key TEXT NOT NULL,
              request_hash TEXT NOT NULL,
              state TEXT NOT NULL,
              status_code INTEGER,
              body_json TEXT,
              expires_at_ms BIGINT NOT NULL,
              created_at_ms BIGINT NOT NULL,
              updated_at_ms BIGINT NOT NULL,
              UNIQUE (workspace_id, method, path, idem_key)
            )`,
          )
          .run();
        ensured = true;
      };
      return {
        async claimSlot(workspaceId, method, path, idemKey, requestHash, nowMs = Date.now()) {
          await ensureTable();
          await db
            .prepare(
              "DELETE FROM http_idempotency WHERE workspace_id = ? AND method = ? AND path = ? AND idem_key = ? AND expires_at_ms <= ?",
            )
            .bind(workspaceId, method, path, idemKey, nowMs)
            .run();
          const ins = await db
            .prepare(
              `INSERT INTO http_idempotency (workspace_id, method, path, idem_key, request_hash, state, status_code, body_json, expires_at_ms, created_at_ms, updated_at_ms)
               VALUES (?, ?, ?, ?, ?, 'in_flight', NULL, NULL, ?, ?, ?)
               ON CONFLICT (workspace_id, method, path, idem_key) DO NOTHING`,
            )
            .bind(workspaceId, method, path, idemKey, requestHash, nowMs + IDEM_TTL_MS, nowMs, nowMs)
            .run();
          if (Number(ins?.meta?.changes ?? 0) === 1) {
            return { decision: "ClaimedNew", cached: null };
          }
          const existing = await db
            .prepare(
              "SELECT request_hash, state, status_code, body_json FROM http_idempotency WHERE workspace_id = ? AND method = ? AND path = ? AND idem_key = ?",
            )
            .bind(workspaceId, method, path, idemKey)
            .first();
          if (!existing) {
            return { decision: "ConflictInFlight", cached: null };
          }
          if (existing.request_hash !== requestHash) {
            return { decision: "ConflictFingerprint", cached: null };
          }
          if (existing.state === "in_flight") {
            return { decision: "ConflictInFlight", cached: null };
          }
          if (existing.state === "committed") {
            return {
              decision: "ReplayCached",
              cached: {
                status: Number(existing.status_code ?? 200),
                body: JSON.parse(existing.body_json || "{}"),
              },
            };
          }
          return { decision: "ConflictAmbiguous", cached: null };
        },
        async commitSlot(workspaceId, method, path, idemKey, cached, nowMs = Date.now()) {
          await ensureTable();
          const res = await db
            .prepare(
              `UPDATE http_idempotency
               SET state = 'committed', status_code = ?, body_json = ?, expires_at_ms = ?, updated_at_ms = ?
               WHERE workspace_id = ? AND method = ? AND path = ? AND idem_key = ? AND state = 'in_flight'`,
            )
            .bind(
              Number(cached?.status ?? 200),
              JSON.stringify(cached?.body ?? {}),
              nowMs + IDEM_TTL_MS,
              nowMs,
              workspaceId,
              method,
              path,
              idemKey,
            )
            .run();
          return Number(res?.meta?.changes ?? 0) === 1;
        },
        async releaseSlot(workspaceId, method, path, idemKey) {
          await ensureTable();
          const res = await db
            .prepare(
              "DELETE FROM http_idempotency WHERE workspace_id = ? AND method = ? AND path = ? AND idem_key = ? AND state = 'in_flight'",
            )
            .bind(workspaceId, method, path, idemKey)
            .run();
          return Number(res?.meta?.changes ?? 0) === 1;
        },
        async markAmbiguous(workspaceId, method, path, idemKey, nowMs = Date.now()) {
          await ensureTable();
          const res = await db
            .prepare(
              `UPDATE http_idempotency
               SET state = 'ambiguous', status_code = NULL, body_json = NULL, expires_at_ms = ?, updated_at_ms = ?
               WHERE workspace_id = ? AND method = ? AND path = ? AND idem_key = ? AND state = 'in_flight'`,
            )
            .bind(nowMs + IDEM_TTL_MS, nowMs, workspaceId, method, path, idemKey)
            .run();
          return Number(res?.meta?.changes ?? 0) === 1;
        },
      };
    })(),
  };
}
