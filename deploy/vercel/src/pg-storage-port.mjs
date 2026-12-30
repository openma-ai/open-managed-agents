/**
 * PostgreSQL `KernelStoragePort` implementation for Vercel Serverless (`deploy/vercel`),
 * backing the unified Hono `deploy/shared/kernel-app.mjs` HTTP Server Port.
 *
 * Iron rules: zero foreign keys, zero `FOR UPDATE`, zero physical `pk` in domain logic or ordering.
 */

import { decodeStoredEventPayload } from "./blob-port.mjs";
import { KernelHttpError, nextId } from "./kernel-app.mjs";
import {
  casAcquireLease,
  casAppendUserEvents,
  casCommitArchiveWatermark,
  casCommitCompactionBase,
  casCommitRunnerEvents,
  casParkThreadForCalls,
  casSettleThread,
  ensureThread,
  gcArchivedEvents,
  readThreadHead,
  readThreadLease,
  withTx,
} from "./pg-cas.mjs";

const KERNEL_BLOB_KV_NAMESPACE = "kernel_blob";
const KERNEL_BLOB_KV_TTL_MS = 315_360_000_000;

function parseEventRow(row) {
  let payload = {};
  try {
    payload = decodeStoredEventPayload(row.payload_json);
  } catch {
    payload = { raw: row.payload_json };
  }
  return {
    workspace_id: row.workspace_id,
    session_id: row.session_id,
    thread_id: row.thread_id,
    thread_seq: Number(row.thread_seq),
    event_id: row.event_id,
    event_type: row.event_type,
    dedupe_key: row.dedupe_key ?? null,
    payload,
    created_at_ms: Number(row.created_at_ms),
  };
}

function isPgUniqueViolation(err) {
  return String(err?.code || err?.message || "").includes("23505");
}

export function createPgStoragePort(pool) {
  return {
    async createAgent(rec) {
      await withTx(pool, async (client) => {
        await client.query(
          "INSERT INTO agents (workspace_id, agent_id, name, latest_version, archived_at_ms, created_at_ms, updated_at_ms) VALUES ($1, $2, $3, $4, NULL, $5, $6)",
          [rec.workspace_id, rec.agent_id, rec.name, rec.version, rec.created_at_ms, rec.updated_at_ms],
        );
        await client.query(
          "INSERT INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
          [
            rec.workspace_id,
            rec.agent_id,
            rec.version,
            rec.provider,
            rec.model,
            rec.harness,
            JSON.stringify(rec.spec ?? {}),
            rec.created_at_ms,
          ],
        );
      });
      return rec;
    },

    async getAgent(workspaceId, agentId) {
      const res = await pool.query(
        "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version AS version, a.archived_at_ms, v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms FROM agents a JOIN agent_versions v ON a.workspace_id = v.workspace_id AND a.agent_id = v.agent_id AND a.latest_version = v.version WHERE a.workspace_id = $1 AND a.agent_id = $2",
        [workspaceId, agentId],
      );
      const r = res.rows?.[0];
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
      const res = await pool.query(
        "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version AS version, a.archived_at_ms, v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms FROM agents a JOIN agent_versions v ON a.workspace_id = v.workspace_id AND a.agent_id = v.agent_id AND a.latest_version = v.version WHERE a.workspace_id = $1 ORDER BY a.created_at_ms DESC, a.agent_id DESC",
        [workspaceId],
      );
      return (res.rows ?? []).map((r) => ({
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
      await withTx(pool, async (client) => {
        const upd = await client.query(
          "UPDATE agents SET name = $3, latest_version = $4, updated_at_ms = $5 WHERE workspace_id = $1 AND agent_id = $2 AND latest_version = $6",
          [workspaceId, agentId, nextName, nextVer, nowMs, cur.version],
        );
        if (!upd.rowCount) {
          throw new KernelHttpError(409, "cas_conflict", "concurrent agent version update");
        }
        await client.query(
          "INSERT INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
          [workspaceId, agentId, nextVer, nextProvider, nextModel, nextHarness, JSON.stringify(nextSpec ?? {}), nowMs],
        );
      });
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
      const res = await pool.query(
        "SELECT workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms FROM agent_versions WHERE workspace_id = $1 AND agent_id = $2 ORDER BY version ASC",
        [workspaceId, agentId],
      );
      return (res.rows ?? []).map((r) => ({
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
      await pool.query(
        "UPDATE agents SET archived_at_ms = COALESCE(archived_at_ms, $3), updated_at_ms = $3 WHERE workspace_id = $1 AND agent_id = $2",
        [workspaceId, agentId, nowMs],
      );
      return this.getAgent(workspaceId, agentId);
    },

    async createSession({ workspace_id, session_id, agent_id, agent_version, config, now_ms }) {
      const agtRes = await pool.query(
        "SELECT agent_id, latest_version FROM agents WHERE workspace_id = $1 AND agent_id = $2",
        [workspace_id, agent_id],
      );
      const agt = agtRes.rows?.[0];
      if (!agt) {
        throw new KernelHttpError(404, "agent_not_found", `agent '${agent_id}' not found`);
      }
      const ver = agent_version ?? Number(agt.latest_version);
      await pool.query(
        "INSERT INTO sessions (workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms) VALUES ($1, $2, $3, $4, $5, 'idle', $6, $7)",
        [workspace_id, session_id, agt.agent_id, ver, JSON.stringify(config ?? {}), now_ms, now_ms],
      );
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
      const res = await pool.query(
        "SELECT workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms FROM sessions WHERE workspace_id = $1 ORDER BY created_at_ms DESC, session_id DESC",
        [workspaceId],
      );
      return (res.rows ?? []).map((r) => ({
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
      const res = await pool.query(
        "SELECT workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms FROM sessions WHERE workspace_id = $1 AND session_id = $2",
        [workspaceId, sessionId],
      );
      const r = res.rows?.[0];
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
      const upd = await pool.query(
        "UPDATE sessions SET config_json = $3, updated_at_ms = $4 WHERE workspace_id = $1 AND session_id = $2",
        [workspaceId, sessionId, JSON.stringify(config ?? {}), nowMs],
      );
      if (!upd.rowCount) return null;
      return this.getSession(workspaceId, sessionId);
    },

    async archiveSession(workspaceId, sessionId, nowMs) {
      const upd = await pool.query(
        "UPDATE sessions SET status = 'archived', updated_at_ms = $3 WHERE workspace_id = $1 AND session_id = $2",
        [workspaceId, sessionId, nowMs],
      );
      if (!upd.rowCount) return null;
      return this.getSession(workspaceId, sessionId);
    },

    async deleteSession(workspaceId, sessionId) {
      return withTx(pool, async (client) => {
        await client.query("DELETE FROM session_events WHERE workspace_id = $1 AND session_id = $2", [workspaceId, sessionId]);
        await client.query("DELETE FROM session_thread_leases WHERE workspace_id = $1 AND session_id = $2", [workspaceId, sessionId]);
        await client.query("DELETE FROM session_threads WHERE workspace_id = $1 AND session_id = $2", [workspaceId, sessionId]);
        const res = await client.query("DELETE FROM sessions WHERE workspace_id = $1 AND session_id = $2", [workspaceId, sessionId]);
        return Boolean(res.rowCount);
      });
    },

    async sessionExists(workspaceId, sessionId) {
      const res = await pool.query(
        "SELECT session_id FROM sessions WHERE workspace_id = $1 AND session_id = $2",
        [workspaceId, sessionId],
      );
      return Boolean(res.rows?.[0]);
    },

    async upsertBond(rec) {
      await pool.query(
        `INSERT INTO bonds (workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (workspace_id, bond_id) DO UPDATE
           SET kind = EXCLUDED.kind,
               endpoint = EXCLUDED.endpoint,
               config_json = EXCLUDED.config_json,
               status = EXCLUDED.status,
               updated_at_ms = EXCLUDED.updated_at_ms`,
        [rec.workspace_id, rec.bond_id, rec.kind, rec.endpoint, JSON.stringify(rec.config ?? {}), rec.status, rec.created_at_ms, rec.updated_at_ms],
      );
      return rec;
    },

    async getBond(workspaceId, bondId) {
      const res = await pool.query(
        "SELECT workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms FROM bonds WHERE workspace_id = $1 AND bond_id = $2",
        [workspaceId, bondId],
      );
      const r = res.rows?.[0];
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
      const res = await pool.query(
        "SELECT workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms FROM bonds WHERE workspace_id = $1 ORDER BY created_at_ms DESC, bond_id DESC",
        [workspaceId],
      );
      return (res.rows ?? []).map((r) => ({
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
      const res = await pool.query(
        "DELETE FROM bonds WHERE workspace_id = $1 AND bond_id = $2",
        [workspaceId, bondId],
      );
      return Boolean(res.rowCount);
    },

    async listUsageEvents(workspaceId, sessionId) {
      const res = sessionId
        ? await pool.query(
            "SELECT workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms FROM usage_events WHERE workspace_id = $1 AND session_id = $2 ORDER BY created_at_ms DESC, usage_event_id DESC LIMIT 100",
            [workspaceId, sessionId],
          )
        : await pool.query(
            "SELECT workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms FROM usage_events WHERE workspace_id = $1 ORDER BY created_at_ms DESC, usage_event_id DESC LIMIT 100",
            [workspaceId],
          );
      return (res.rows ?? []).map((r) => ({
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
        await pool.query(
          "INSERT INTO vaults (workspace_id, vault_id, name, created_at_ms, updated_at_ms) VALUES ($1, $2, $3, $4, $5)",
          [rec.workspace_id, rec.vault_id, rec.name, rec.created_at_ms, rec.updated_at_ms],
        );
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          throw new KernelHttpError(409, "conflict", `vault '${rec.vault_id}' already exists`);
        }
        throw err;
      }
      return rec;
    },

    async listVaults(workspaceId) {
      const res = await pool.query(
        "SELECT workspace_id, vault_id, name, created_at_ms, updated_at_ms FROM vaults WHERE workspace_id = $1 ORDER BY created_at_ms DESC, vault_id DESC",
        [workspaceId],
      );
      return (res.rows ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        vault_id: r.vault_id,
        name: r.name,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async getVault(workspaceId, vaultId) {
      const res = await pool.query(
        "SELECT workspace_id, vault_id, name, created_at_ms, updated_at_ms FROM vaults WHERE workspace_id = $1 AND vault_id = $2",
        [workspaceId, vaultId],
      );
      const r = res.rows?.[0];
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
      const upd = await pool.query(
        "UPDATE vaults SET name = $3, updated_at_ms = $4 WHERE workspace_id = $1 AND vault_id = $2",
        [workspaceId, vaultId, name, nowMs],
      );
      if (!upd.rowCount) return null;
      return this.getVault(workspaceId, vaultId);
    },

    async deleteVault(workspaceId, vaultId) {
      return withTx(pool, async (client) => {
        await client.query("DELETE FROM credentials WHERE workspace_id = $1 AND vault_id = $2", [workspaceId, vaultId]);
        const res = await client.query("DELETE FROM vaults WHERE workspace_id = $1 AND vault_id = $2", [workspaceId, vaultId]);
        return Boolean(res.rowCount);
      });
    },

    async vaultExists(workspaceId, vaultId) {
      const res = await pool.query(
        "SELECT vault_id FROM vaults WHERE workspace_id = $1 AND vault_id = $2",
        [workspaceId, vaultId],
      );
      return Boolean(res.rows?.[0]);
    },

    async getCredential(workspaceId, vaultId, credentialId) {
      const res = await pool.query(
        "SELECT workspace_id, vault_id, credential_id, kind, display_name, created_at_ms, updated_at_ms FROM credentials WHERE workspace_id = $1 AND vault_id = $2 AND credential_id = $3",
        [workspaceId, vaultId, credentialId],
      );
      const r = res.rows?.[0];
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
      const res = await pool.query(
        "SELECT workspace_id, vault_id, credential_id, kind, display_name, created_at_ms, updated_at_ms FROM credentials WHERE workspace_id = $1 AND vault_id = $2 ORDER BY created_at_ms DESC, credential_id DESC",
        [workspaceId, vaultId],
      );
      return (res.rows ?? []).map((r) => ({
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
      return withTx(pool, async (client) => {
        const existing = await client.query(
          "SELECT created_at_ms FROM credentials WHERE workspace_id = $1 AND vault_id = $2 AND credential_id = $3",
          [workspace_id, vault_id, credential_id],
        );
        const createdAt = existing.rows?.[0] ? Number(existing.rows[0].created_at_ms) : now_ms;
        const wasRotation = Boolean(existing.rows?.[0]);
        await client.query(
          `INSERT INTO credentials (workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (workspace_id, vault_id, credential_id) DO UPDATE
             SET kind = EXCLUDED.kind,
                 display_name = EXCLUDED.display_name,
                 ciphertext = EXCLUDED.ciphertext,
                 updated_at_ms = EXCLUDED.updated_at_ms`,
          [workspace_id, vault_id, credential_id, kind, display_name, ciphertext, createdAt, now_ms],
        );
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
      });
    },

    async deleteCredential(workspaceId, vaultId, credentialId) {
      const delRes = await pool.query(
        "DELETE FROM credentials WHERE workspace_id = $1 AND vault_id = $2 AND credential_id = $3",
        [workspaceId, vaultId, credentialId],
      );
      return Boolean(delRes.rowCount);
    },

    async upsertSkillVersion({ workspace_id, skill_id, name, blob_key, sha256, now_ms }) {
      return withTx(pool, async (client) => {
        const existingRes = await client.query(
          "SELECT skill_id, latest_version, created_at_ms FROM skills WHERE workspace_id = $1 AND skill_id = $2",
          [workspace_id, skill_id],
        );
        const existing = existingRes.rows?.[0];
        let nextVer = 1;
        let createdAt = now_ms;
        if (!existing) {
          await client.query(
            "INSERT INTO skills (workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms) VALUES ($1, $2, $3, 1, $4, $5)",
            [workspace_id, skill_id, name, now_ms, now_ms],
          );
        } else {
          const curVer = Number(existing.latest_version);
          nextVer = curVer + 1;
          createdAt = Number(existing.created_at_ms);
          const upd = await client.query(
            "UPDATE skills SET name = $3, latest_version = $4, updated_at_ms = $5 WHERE workspace_id = $1 AND skill_id = $2 AND latest_version = $6",
            [workspace_id, skill_id, name, nextVer, now_ms, curVer],
          );
          if (!upd.rowCount) {
            throw new KernelHttpError(409, "cas_conflict", "CAS_CONFLICT: concurrent skill version update");
          }
        }
        await client.query(
          "INSERT INTO skill_versions (workspace_id, skill_id, version, blob_key, sha256, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6)",
          [workspace_id, skill_id, nextVer, blob_key, sha256, now_ms],
        );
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
      });
    },

    async listSkills(workspaceId) {
      const res = await pool.query(
        "SELECT workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms FROM skills WHERE workspace_id = $1 ORDER BY created_at_ms DESC, skill_id DESC",
        [workspaceId],
      );
      return (res.rows ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        skill_id: r.skill_id,
        name: r.name,
        latest_version: Number(r.latest_version),
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async getSkill(workspaceId, skillId) {
      const res = await pool.query(
        "SELECT workspace_id, skill_id, name, latest_version, created_at_ms, updated_at_ms FROM skills WHERE workspace_id = $1 AND skill_id = $2",
        [workspaceId, skillId],
      );
      const r = res.rows?.[0];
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
      return withTx(pool, async (client) => {
        await client.query("DELETE FROM skill_versions WHERE workspace_id = $1 AND skill_id = $2", [workspaceId, skillId]);
        const res = await client.query("DELETE FROM skills WHERE workspace_id = $1 AND skill_id = $2", [workspaceId, skillId]);
        return Boolean(res.rowCount);
      });
    },

    async listSkillVersions(workspaceId, skillId) {
      const res = await pool.query(
        "SELECT workspace_id, skill_id, version, blob_key, sha256, created_at_ms FROM skill_versions WHERE workspace_id = $1 AND skill_id = $2 ORDER BY version DESC",
        [workspaceId, skillId],
      );
      return (res.rows ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        skill_id: r.skill_id,
        version: Number(r.version),
        blob_key: r.blob_key,
        sha256: r.sha256,
        created_at_ms: Number(r.created_at_ms),
      }));
    },

    async getSkillVersion(workspaceId, skillId, version) {
      const res = await pool.query(
        "SELECT workspace_id, skill_id, version, blob_key, sha256, created_at_ms FROM skill_versions WHERE workspace_id = $1 AND skill_id = $2 AND version = $3",
        [workspaceId, skillId, Number(version)],
      );
      const r = res.rows?.[0];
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
      const res = await pool.query(
        "DELETE FROM skill_versions WHERE workspace_id = $1 AND skill_id = $2 AND version = $3",
        [workspaceId, skillId, Number(version)],
      );
      return Boolean(res.rowCount);
    },

    async createFile(rec) {
      try {
        await pool.query(
          "INSERT INTO files (workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
          [
            rec.workspace_id,
            rec.file_id,
            rec.filename,
            rec.mime_type,
            rec.size_bytes,
            rec.blob_key,
            rec.sha256,
            rec.created_at_ms,
          ],
        );
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          throw new KernelHttpError(409, "conflict", `file '${rec.file_id}' already exists`);
        }
        throw err;
      }
      return rec;
    },

    async listFiles(workspaceId) {
      const res = await pool.query(
        "SELECT workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms FROM files WHERE workspace_id = $1 ORDER BY created_at_ms DESC, file_id DESC",
        [workspaceId],
      );
      return (res.rows ?? []).map((r) => ({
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
      const res = await pool.query(
        "SELECT workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms FROM files WHERE workspace_id = $1 AND file_id = $2",
        [workspaceId, fileId],
      );
      const r = res.rows?.[0];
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
      const res = await pool.query(
        "DELETE FROM files WHERE workspace_id = $1 AND file_id = $2",
        [workspaceId, fileId],
      );
      return Boolean(res.rowCount);
    },

    async createMemoryStore(rec) {
      try {
        await pool.query(
          "INSERT INTO memory_stores (workspace_id, store_id, name, description, created_at_ms, updated_at_ms) VALUES ($1, $2, $3, $4, $5, $6)",
          [
            rec.workspace_id,
            rec.store_id,
            rec.name,
            rec.description,
            rec.created_at_ms,
            rec.updated_at_ms,
          ],
        );
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          throw new KernelHttpError(409, "conflict", `memory store '${rec.store_id}' already exists`);
        }
        throw err;
      }
      return rec;
    },

    async listMemoryStores(workspaceId) {
      const res = await pool.query(
        "SELECT workspace_id, store_id, name, description, created_at_ms, updated_at_ms FROM memory_stores WHERE workspace_id = $1 ORDER BY created_at_ms DESC, store_id DESC",
        [workspaceId],
      );
      return (res.rows ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        store_id: r.store_id,
        name: r.name,
        description: r.description ?? null,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      }));
    },

    async getMemoryStore(workspaceId, storeId) {
      const res = await pool.query(
        "SELECT workspace_id, store_id, name, description, created_at_ms, updated_at_ms FROM memory_stores WHERE workspace_id = $1 AND store_id = $2",
        [workspaceId, storeId],
      );
      const r = res.rows?.[0];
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
      await pool.query(
        "UPDATE memory_stores SET name = $3, description = $4, updated_at_ms = $5 WHERE workspace_id = $1 AND store_id = $2",
        [workspaceId, storeId, nextName, nextDesc, nowMs],
      );
      return { ...cur, name: nextName, description: nextDesc, updated_at_ms: nowMs };
    },

    async deleteMemoryStore(workspaceId, storeId) {
      return withTx(pool, async (client) => {
        await client.query("DELETE FROM memory_versions WHERE workspace_id = $1 AND store_id = $2", [workspaceId, storeId]);
        await client.query("DELETE FROM memories WHERE workspace_id = $1 AND store_id = $2", [workspaceId, storeId]);
        const res = await client.query("DELETE FROM memory_stores WHERE workspace_id = $1 AND store_id = $2", [workspaceId, storeId]);
        return Boolean(res.rowCount);
      });
    },

    async memoryStoreExists(workspaceId, storeId) {
      const res = await pool.query(
        "SELECT store_id FROM memory_stores WHERE workspace_id = $1 AND store_id = $2",
        [workspaceId, storeId],
      );
      return Boolean(res.rows?.[0]);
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
      return withTx(pool, async (client) => {
        const existingRes = await client.query(
          "SELECT memory_id, version FROM memories WHERE workspace_id = $1 AND store_id = $2 AND path = $3",
          [workspace_id, store_id, path],
        );
        const existing = existingRes.rows?.[0];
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
          await client.query(
            "INSERT INTO memories (workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms) VALUES ($1, $2, $3, $4, $5, $6, 1, $7)",
            [workspace_id, store_id, memoryId, path, content_sha256, size_bytes, now_ms],
          );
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
          const upd = await client.query(
            "UPDATE memories SET content_sha256 = $4, size_bytes = $5, version = $6, updated_at_ms = $7 WHERE workspace_id = $1 AND store_id = $2 AND memory_id = $3 AND version = $8",
            [workspace_id, store_id, memoryId, content_sha256, size_bytes, nextVer, now_ms, curVer],
          );
          if (!upd.rowCount) {
            throw new KernelHttpError(409, "cas_conflict", "CAS_CONFLICT: concurrent memory update");
          }
        }
        await client.query(
          "INSERT INTO memory_versions (workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8)",
          [workspace_id, store_id, memoryId, version_id, nextVer, content_sha256, content, now_ms],
        );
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
      });
    },

    async getMemoryByPath(workspaceId, storeId, normPath) {
      const mRes = await pool.query(
        "SELECT workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms FROM memories WHERE workspace_id = $1 AND store_id = $2 AND path = $3",
        [workspaceId, storeId, normPath],
      );
      const m = mRes.rows?.[0];
      if (!m) return null;
      const vRes = await pool.query(
        "SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms FROM memory_versions WHERE workspace_id = $1 AND store_id = $2 AND memory_id = $3 AND version = $4",
        [workspaceId, storeId, m.memory_id, Number(m.version)],
      );
      const v = vRes.rows?.[0];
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
      const mRes = await pool.query(
        "SELECT workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms FROM memories WHERE workspace_id = $1 AND store_id = $2 AND memory_id = $3",
        [workspaceId, storeId, memoryId],
      );
      const m = mRes.rows?.[0];
      if (!m) return null;
      const vRes = await pool.query(
        "SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms FROM memory_versions WHERE workspace_id = $1 AND store_id = $2 AND memory_id = $3 AND version = $4",
        [workspaceId, storeId, m.memory_id, Number(m.version)],
      );
      const v = vRes.rows?.[0];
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
      return withTx(pool, async (client) => {
        await client.query("DELETE FROM memory_versions WHERE workspace_id = $1 AND store_id = $2 AND memory_id = $3", [workspaceId, storeId, memoryId]);
        const res = await client.query("DELETE FROM memories WHERE workspace_id = $1 AND store_id = $2 AND memory_id = $3", [workspaceId, storeId, memoryId]);
        return Boolean(res.rowCount);
      });
    },

    async listMemories(workspaceId, storeId) {
      const res = await pool.query(
        "SELECT workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version, updated_at_ms FROM memories WHERE workspace_id = $1 AND store_id = $2 ORDER BY path ASC",
        [workspaceId, storeId],
      );
      return (res.rows ?? []).map((r) => ({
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
      const res = await pool.query(
        "SELECT workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms FROM memory_versions WHERE workspace_id = $1 AND store_id = $2 AND memory_id = $3 ORDER BY version DESC",
        [workspaceId, storeId, memoryId],
      );
      return (res.rows ?? []).map((v) => ({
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
      const res = await pool.query(
        `UPDATE memory_versions
         SET content_sha256 = NULL,
             inline_content = NULL,
             redacted_at_ms = COALESCE(redacted_at_ms, $4)
         WHERE workspace_id = $1 AND store_id = $2 AND version_id = $3
         RETURNING workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, redacted_at_ms, created_at_ms`,
        [workspaceId, storeId, versionId, nowMs],
      );
      const v = res.rows?.[0];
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
      await pool.query(
        `INSERT INTO kv_entries (namespace, entry_key, value_json, expires_at_ms)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (namespace, entry_key) DO UPDATE
           SET value_json = EXCLUDED.value_json,
               expires_at_ms = EXCLUDED.expires_at_ms`,
        [KERNEL_BLOB_KV_NAMESPACE, kvKey, JSON.stringify({ content }), nowMs + KERNEL_BLOB_KV_TTL_MS],
      );
    },

    async getKvBlob(workspaceId, kind, sha) {
      const kvKey = `${workspaceId}:${kind}:${sha}`;
      const kvRes = await pool.query(
        "SELECT value_json FROM kv_entries WHERE namespace = $1 AND entry_key = $2",
        [KERNEL_BLOB_KV_NAMESPACE, kvKey],
      );
      const raw = kvRes.rows?.[0]?.value_json;
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        return typeof parsed?.content === "string" ? parsed.content : null;
      } catch {
        return null;
      }
    },

    forSession(workspaceId, sessionId) {
      return {
        mode: null,
        async ensureThread(threadId, nowMs) {
          return ensureThread(pool, workspaceId, sessionId, threadId, nowMs);
        },
        async listSessionHeads() {
          const headRes = await pool.query(
            "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads WHERE workspace_id = $1 AND session_id = $2 ORDER BY thread_id ASC",
            [workspaceId, sessionId],
          );
          return headRes.rows ?? [];
        },
        async archiveThread(threadId, nowMs) {
          const head = await readThreadHead(pool, workspaceId, sessionId, threadId);
          if (!head) throw new KernelHttpError(404, "not_found", `thread '${threadId}' not found`);
          if (head.phase === "archived") return head;
          if (head.phase === "running" || Number(head.open_calls_count ?? 0) > 0) {
            throw new KernelHttpError(
              409,
              "cas_conflict",
              `cannot archive active thread '${threadId}' (phase=${head.phase})`,
            );
          }
          const upd = await pool.query(
            "UPDATE session_threads SET phase = 'archived', ready_kind = 'none', wake_at_ms = NULL, active_turn_id = NULL, updated_at_ms = $4 WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3 AND phase != 'running' AND open_calls_count = 0",
            [workspaceId, sessionId, threadId, nowMs],
          );
          if (!upd.rowCount) {
            const fresh = await readThreadHead(pool, workspaceId, sessionId, threadId);
            if (fresh?.phase === "archived") return fresh;
            throw new KernelHttpError(409, "cas_conflict", "thread became active during archive");
          }
          return readThreadHead(pool, workspaceId, sessionId, threadId);
        },
        async listAllSessionEventsFallback() {
          const res = await pool.query(
            "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 ORDER BY created_at_ms ASC, thread_id ASC, thread_seq ASC, event_id ASC",
            [workspaceId, sessionId],
          );
          return (res.rows ?? []).map(parseEventRow);
        },
        async readThreadHead(threadId) {
          return readThreadHead(pool, workspaceId, sessionId, threadId);
        },
        async readThreadHeadAndLease(threadId) {
          const [head, lease] = await Promise.all([
            readThreadHead(pool, workspaceId, sessionId, threadId),
            readThreadLease(pool, workspaceId, sessionId, threadId),
          ]);
          return { head, lease };
        },
        async listThreadEvents(threadId, afterSeq, limit) {
          const res = await pool.query(
            "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3 AND thread_seq > $4 ORDER BY thread_seq ASC LIMIT $5",
            [workspaceId, sessionId, threadId, afterSeq, limit],
          );
          return (res.rows ?? []).map(parseEventRow);
        },
        async appendUserEvents(threadId, inputs, nowMs) {
          const key = { workspaceId, sessionId, threadId };
          const preHead = await readThreadHead(pool, workspaceId, sessionId, threadId);
          if (preHead && preHead.phase === "archived") {
            throw new KernelHttpError(
              409,
              "thread_archived",
              `cannot append events to archived thread '${threadId}'`,
            );
          }
          if (!preHead) {
            await ensureThread(pool, workspaceId, sessionId, threadId, nowMs);
          }
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const head =
              attempt === 0 && preHead
                ? preHead
                : await readThreadHead(pool, workspaceId, sessionId, threadId);
            if (head?.phase === "archived") {
              throw new KernelHttpError(
                409,
                "thread_archived",
                `cannot append events to archived thread '${threadId}'`,
              );
            }
            try {
              return await casAppendUserEvents(pool, key, head.applied_seq, inputs, nowMs);
            } catch (err) {
              if (String(err?.message || err).includes("CAS_CONFLICT")) continue;
              throw new KernelHttpError(409, "conflict", String(err?.message || err));
            }
          }
          throw new KernelHttpError(409, "cas_conflict", "concurrent writes exhausted CAS retries");
        },
        async acquireLease(threadId, expectedEpoch, ownerId, nowMs, ttlMs) {
          return casAcquireLease(
            pool,
            { workspaceId, sessionId, threadId },
            expectedEpoch,
            ownerId,
            nowMs,
            ttlMs,
          );
        },
        async commitCompactionBase(
          threadId,
          ownerId,
          epoch,
          expectedAppliedSeq,
          expectedBaseSeq,
          nextBaseSeq,
          cmpEvent,
          nowMs,
        ) {
          return casCommitCompactionBase(
            pool,
            { workspaceId, sessionId, threadId },
            ownerId,
            epoch,
            expectedAppliedSeq,
            expectedBaseSeq,
            nextBaseSeq,
            cmpEvent,
            nowMs,
          );
        },
        async settleThread(threadId, ownerId, epoch, expectedAppliedSeq, nextConsumedInputSeq, nowMs) {
          return casSettleThread(
            pool,
            { workspaceId, sessionId, threadId },
            ownerId,
            epoch,
            expectedAppliedSeq,
            nextConsumedInputSeq,
            nowMs,
          );
        },
        async commitArchiveWatermark(
          threadId,
          expectedArchivedSeq,
          nextArchivedSeq,
          manifestKey,
          isFreeze,
          nowMs,
        ) {
          return casCommitArchiveWatermark(
            pool,
            { workspaceId, sessionId, threadId },
            expectedArchivedSeq,
            nextArchivedSeq,
            manifestKey,
            isFreeze,
            nowMs,
          );
        },
        async gcArchivedEvents(threadId) {
          return gcArchivedEvents(pool, { workspaceId, sessionId, threadId });
        },
        async runCasTest() {
          const t0 = performance.now();
          const now = Date.now();
          const key = { workspaceId, sessionId, threadId: "main" };
          await ensureThread(pool, key.workspaceId, key.sessionId, key.threadId, now);

          await casAppendUserEvents(
            pool,
            key,
            0,
            [
              {
                event_id: nextId("sevt"),
                event_type: "user.message",
                dedupe_key: `dedupe_${sessionId}`,
                payload: { text: "cas test" },
                is_user_input: true,
                created_at_ms: now,
              },
            ],
            now,
          );

          let duplicateRejected = false;
          try {
            await casAppendUserEvents(
              pool,
              key,
              1,
              [
                {
                  event_id: nextId("sevt"),
                  event_type: "user.message",
                  dedupe_key: `dedupe_${sessionId}`,
                  payload: { text: "duplicate" },
                  is_user_input: true,
                  created_at_ms: now + 1,
                },
              ],
              now + 1,
            );
          } catch {
            duplicateRejected = true;
          }

          const lease = await casAcquireLease(pool, key, 0, "ctrl_live", now + 2, 30_000);
          let staleEpochRejected = false;
          try {
            await casCommitRunnerEvents(
              pool,
              key,
              "ctrl_stale",
              0,
              [
                {
                  event_id: nextId("sevt"),
                  event_type: "agent.message",
                  payload: { text: "zombie write must rollback" },
                  created_at_ms: now + 3,
                },
              ],
              {
                expectedAppliedSeq: 1,
                nextPhase: "running",
                nextReadyKind: "none",
                nowMs: now + 3,
              },
            );
          } catch {
            staleEpochRejected = true;
          }

          const countRes = await pool.query(
            "SELECT COUNT(*)::int AS cnt FROM session_events WHERE workspace_id = $1 AND session_id = $2",
            [key.workspaceId, key.sessionId],
          );
          const eventsAfterRollback = Number(countRes.rows?.[0]?.cnt ?? 0);

          const parked = await casParkThreadForCalls(
            pool,
            key,
            "ctrl_live",
            lease.epoch,
            1,
            1,
            1,
            now + 4,
          );
          const leaseAfterPark = await readThreadLease(
            pool,
            key.workspaceId,
            key.sessionId,
            key.threadId,
          );

          const woken = await casAppendUserEvents(
            pool,
            key,
            1,
            [
              {
                event_id: nextId("sevt"),
                event_type: "user.mcp_tool_result",
                payload: { call_id: "call_1", output: { ok: true } },
                is_user_input: false,
                created_at_ms: now + 5,
              },
            ],
            now + 5,
          );

          const lease2 = await casAcquireLease(
            pool,
            key,
            leaseAfterPark.epoch,
            "ctrl_compact",
            now + 6,
            30_000,
          );
          await casSettleThread(pool, key, "ctrl_compact", lease2.epoch, 2, 1, now + 7);
          const lease3 = await casAcquireLease(
            pool,
            key,
            lease2.epoch,
            "ctrl_compact2",
            now + 8,
            30_000,
          );
          const compacted = await casCommitCompactionBase(
            pool,
            key,
            "ctrl_compact2",
            lease3.epoch,
            2,
            0,
            2,
            {
              event_id: nextId("sevt"),
              event_type: "session.compaction_summary",
              payload: { cut_seq: 2, summary: "compacted" },
              created_at_ms: now + 9,
            },
            now + 9,
          );
          let staleCompactionRejected = false;
          try {
            await casCommitCompactionBase(
              pool,
              key,
              "ctrl_compact2",
              lease3.epoch,
              3,
              0,
              3,
              {
                event_id: nextId("sevt"),
                event_type: "session.compaction_summary",
                payload: { cut_seq: 3, summary: "stale draft" },
                created_at_ms: now + 10,
              },
              now + 10,
            );
          } catch {
            staleCompactionRejected = true;
          }

          return {
            ok:
              duplicateRejected &&
              staleEpochRejected &&
              eventsAfterRollback === 1 &&
              parked.phase === "requires_action" &&
              leaseAfterPark.owner_id === null &&
              woken.head.phase === "idle" &&
              woken.head.ready_kind === "immediate" &&
              compacted.base_seq === 2 &&
              compacted.applied_seq === 3 &&
              staleCompactionRejected,
            duplicate_rejected: duplicateRejected,
            stale_epoch_rolled_back: staleEpochRejected,
            events_after_rollback: eventsAfterRollback,
            parked_phase: parked.phase,
            lease_released_on_park: leaseAfterPark.owner_id === null,
            woken_phase: woken.head.phase,
            woken_ready_kind: woken.head.ready_kind,
            compacted_base_seq: compacted.base_seq,
            stale_compaction_rejected: staleCompactionRejected,
            elapsed_ms: Number((performance.now() - t0).toFixed(2)),
          };
        },
      };
    },

    // Outer HTTP Idempotency store (`http_idempotency`, strictly outside 16+2 Pure Kernel, `INV-S25`).
    idempotency: (() => {
      let ensured = false;
      const IDEM_TTL_MS = 86_400_000;
      const ensureTable = async () => {
        if (ensured) return;
        await pool.query(
          `CREATE TABLE IF NOT EXISTS http_idempotency (
            pk BIGSERIAL PRIMARY KEY,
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
        );
        ensured = true;
      };
      return {
        async claimSlot(workspaceId, method, path, idemKey, requestHash, nowMs = Date.now()) {
          await ensureTable();
          await pool.query(
            "DELETE FROM http_idempotency WHERE workspace_id = $1 AND method = $2 AND path = $3 AND idem_key = $4 AND expires_at_ms <= $5",
            [workspaceId, method, path, idemKey, nowMs],
          );
          const ins = await pool.query(
            `INSERT INTO http_idempotency (workspace_id, method, path, idem_key, request_hash, state, status_code, body_json, expires_at_ms, created_at_ms, updated_at_ms)
             VALUES ($1, $2, $3, $4, $5, 'in_flight', NULL, NULL, $6, $7, $8)
             ON CONFLICT (workspace_id, method, path, idem_key) DO NOTHING
             RETURNING pk`,
            [workspaceId, method, path, idemKey, requestHash, nowMs + IDEM_TTL_MS, nowMs, nowMs],
          );
          if ((ins.rows?.length ?? 0) === 1 || Number(ins.rowCount ?? 0) === 1) {
            return { decision: "ClaimedNew", cached: null };
          }
          const res = await pool.query(
            "SELECT request_hash, state, status_code, body_json FROM http_idempotency WHERE workspace_id = $1 AND method = $2 AND path = $3 AND idem_key = $4",
            [workspaceId, method, path, idemKey],
          );
          const existing = res.rows?.[0];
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
          const res = await pool.query(
            `UPDATE http_idempotency
             SET state = 'committed', status_code = $1, body_json = $2, expires_at_ms = $3, updated_at_ms = $4
             WHERE workspace_id = $5 AND method = $6 AND path = $7 AND idem_key = $8 AND state = 'in_flight'`,
            [
              Number(cached?.status ?? 200),
              JSON.stringify(cached?.body ?? {}),
              nowMs + IDEM_TTL_MS,
              nowMs,
              workspaceId,
              method,
              path,
              idemKey,
            ],
          );
          return Number(res.rowCount ?? 0) === 1;
        },
        async releaseSlot(workspaceId, method, path, idemKey) {
          await ensureTable();
          const res = await pool.query(
            "DELETE FROM http_idempotency WHERE workspace_id = $1 AND method = $2 AND path = $3 AND idem_key = $4 AND state = 'in_flight'",
            [workspaceId, method, path, idemKey],
          );
          return Number(res.rowCount ?? 0) === 1;
        },
        async markAmbiguous(workspaceId, method, path, idemKey, nowMs = Date.now()) {
          await ensureTable();
          const res = await pool.query(
            `UPDATE http_idempotency
             SET state = 'ambiguous', status_code = NULL, body_json = NULL, expires_at_ms = $1, updated_at_ms = $2
             WHERE workspace_id = $3 AND method = $4 AND path = $5 AND idem_key = $6 AND state = 'in_flight'`,
            [nowMs + IDEM_TTL_MS, nowMs, workspaceId, method, path, idemKey],
          );
          return Number(res.rowCount ?? 0) === 1;
        },
      };
    })(),
  };
}
