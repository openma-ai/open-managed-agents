/**
 * Open Managed Agents v2 — Pure Kernel Resource Hono Routes
 * (Bonds, Usage Ledger, Vaults & AES-256-GCM Credentials, Skills, Files, & Memory Stores).
 *
 * Single source of truth (`deploy/shared/routes-resources.mjs`, synced zero-drift into both
 * `deploy/vercel/src/routes-resources.mjs` and `deploy/cloudflare/src/routes-resources.mjs`).
 */

import {
  CORS_HEADERS,
  TEXT_DECODER,
  TEXT_ENCODER,
  errorResp,
  jsonResp,
  nextId,
  normalizeMemoryPath,
  sealCredentialSecret,
  sha256Hex,
} from "./auth-shell.mjs";

async function putKernelBlob(storage, blobPort, workspaceId, kind, blobKey, sha, content, nowMs) {
  const bytes = TEXT_ENCODER.encode(content);
  if (blobPort) {
    await blobPort.put(blobKey, bytes, sha);
    return bytes.byteLength;
  }
  await storage.putKvBlob(workspaceId, kind, sha, content, nowMs);
  return bytes.byteLength;
}

async function getKernelBlobUtf8(storage, blobPort, workspaceId, kind, blobKey, sha) {
  if (blobPort) {
    try {
      const bytes = await blobPort.get(blobKey);
      if (bytes) return TEXT_DECODER.decode(bytes);
    } catch {
      // Fall back to kv_entries when object was stored prior to BlobPort enablement
    }
  }
  return storage.getKvBlob(workspaceId, kind, sha);
}

export function registerResourceRoutes(app, ctx) {
  const { env = {}, getStorage, getBlobPort = () => null } = ctx;

  // 10. Bonds registry
  app.get("/v1/bonds", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listBonds(principal.workspaceId);
    return jsonResp({ data });
  });

  // 11. Fixed-point Picodollar Usage Ledger + totals
  app.get("/v1/usage", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = new URL(c.req.url).searchParams.get("session_id") || null;
    const data = await storage.listUsageEvents(principal.workspaceId, sessionId);
    const totals = data.reduce(
      (acc, item) => ({
        events_count: acc.events_count + 1,
        input_tokens: acc.input_tokens + item.input_tokens,
        output_tokens: acc.output_tokens + item.output_tokens,
        cost_picodollars: acc.cost_picodollars + item.cost_picodollars,
      }),
      { events_count: 0, input_tokens: 0, output_tokens: 0, cost_picodollars: 0 },
    );
    return jsonResp({ data, totals });
  });

  // 12. Pure Kernel Vaults & Encrypted Credentials (`INV-SEC3`, `INV-L9`, zero secret echo)
  app.post("/v1/vaults", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "vault name cannot be empty");
    const now = Date.now();
    const vault = await storage.createVault({
      workspace_id: principal.workspaceId,
      vault_id: req.vault_id || nextId("vlt"),
      name,
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp(vault, 201);
  });

  app.get("/v1/vaults", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listVaults(principal.workspaceId);
    return jsonResp({ data });
  });

  app.get("/v1/vaults/:vaultId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const v = await storage.getVault(principal.workspaceId, c.req.param("vaultId"));
    if (!v) return errorResp(404, "vault_not_found", "vault not found");
    return jsonResp(v);
  });

  const updateVaultHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "vault name cannot be empty");
    const updated = await storage.updateVault(principal.workspaceId, c.req.param("vaultId"), name, Date.now());
    if (!updated) return errorResp(404, "vault_not_found", "vault not found");
    return jsonResp(updated);
  };
  app.post("/v1/vaults/:vaultId", updateVaultHandler);
  app.patch("/v1/vaults/:vaultId", updateVaultHandler);

  app.delete("/v1/vaults/:vaultId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const deleted = await storage.deleteVault(principal.workspaceId, vaultId);
    if (!deleted) return errorResp(404, "vault_not_found", "vault not found");
    return jsonResp({ id: vaultId, type: "vault_deleted", deleted: true, mcp_servers_invalidated: 0 });
  });

  app.post("/v1/vaults/:vaultId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const vault = await storage.getVault(principal.workspaceId, vaultId);
    if (!vault) return errorResp(404, "vault_not_found", "vault not found");
    const creds = await storage.listCredentials(principal.workspaceId, vaultId);
    for (const cr of creds) {
      await storage.deleteCredential(principal.workspaceId, vaultId, cr.credential_id);
    }
    const now = Date.now();
    return jsonResp({
      ...vault,
      archived_at: new Date(now).toISOString(),
      archived_at_ms: now,
      updated_at_ms: now,
    });
  });

  app.get("/v1/vaults/:vaultId/credentials/:credentialId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = await storage.getCredential(
      principal.workspaceId,
      c.req.param("vaultId"),
      c.req.param("credentialId"),
    );
    if (!rec) return errorResp(404, "credential_not_found", "credential not found");
    return jsonResp(rec);
  });

  const updateCredentialHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const credentialId = c.req.param("credentialId");
    if (!(await storage.vaultExists(principal.workspaceId, vaultId))) {
      return errorResp(404, "vault_not_found", `vault '${vaultId}' not found`);
    }
    const req = await c.req.json().catch(() => ({}));
    const kind = String(req?.kind ?? "").trim();
    const displayName = String(req?.display_name ?? "").trim();
    if (!kind || !displayName || req?.secret === undefined || req?.secret === null || req?.secret === "") {
      return errorResp(400, "invalid_credential", "kind, display_name, and secret are required");
    }
    const ciphertext = await sealCredentialSecret(req.secret, env);
    const { summary } = await storage.upsertCredential({
      workspace_id: principal.workspaceId,
      vault_id: vaultId,
      credential_id: credentialId,
      kind,
      display_name: displayName,
      ciphertext,
      now_ms: Date.now(),
    });
    return jsonResp(summary, 200);
  };
  app.post("/v1/vaults/:vaultId/credentials/:credentialId", updateCredentialHandler);
  app.patch("/v1/vaults/:vaultId/credentials/:credentialId", updateCredentialHandler);

  app.post("/v1/vaults/:vaultId/credentials/:credentialId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const credentialId = c.req.param("credentialId");
    const existing = await storage.getCredential(principal.workspaceId, vaultId, credentialId);
    if (!existing) return errorResp(404, "credential_not_found", "credential not found");
    await storage.deleteCredential(principal.workspaceId, vaultId, credentialId);
    const now = Date.now();
    return jsonResp({
      ...existing,
      archived_at: new Date(now).toISOString(),
      archived_at_ms: now,
      mcp_servers_invalidated: 0,
    });
  });

  app.get("/v1/vaults/:vaultId/credentials", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    if (!(await storage.vaultExists(principal.workspaceId, vaultId))) {
      return errorResp(404, "vault_not_found", `vault '${vaultId}' not found`);
    }
    const data = await storage.listCredentials(principal.workspaceId, vaultId);
    return jsonResp({ data });
  });

  app.post("/v1/vaults/:vaultId/credentials", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    if (!(await storage.vaultExists(principal.workspaceId, vaultId))) {
      return errorResp(404, "vault_not_found", `vault '${vaultId}' not found`);
    }
    const req = await c.req.json().catch(() => ({}));
    const kind = String(req?.kind ?? "").trim();
    const displayName = String(req?.display_name ?? "").trim();
    if (!kind || !displayName) {
      return errorResp(400, "invalid_credential", "kind and display_name are required");
    }
    if (req?.secret === undefined || req?.secret === null || req?.secret === "") {
      return errorResp(400, "invalid_credential", "secret payload cannot be empty");
    }
    const ciphertext = await sealCredentialSecret(req.secret, env);
    const now = Date.now();
    const { summary, wasRotation } = await storage.upsertCredential({
      workspace_id: principal.workspaceId,
      vault_id: vaultId,
      credential_id: req.credential_id || nextId("cred"),
      kind,
      display_name: displayName,
      ciphertext,
      now_ms: now,
    });
    return jsonResp(summary, wasRotation ? 200 : 201);
  });

  app.delete("/v1/vaults/:vaultId/credentials/:credentialId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const credentialId = c.req.param("credentialId");
    const deleted = await storage.deleteCredential(principal.workspaceId, vaultId, credentialId);
    if (!deleted) return errorResp(404, "credential_not_found", "credential not found");
    return jsonResp({
      deleted: true,
      vault_id: vaultId,
      credential_id: credentialId,
      mcp_servers_invalidated: 0,
    });
  });

  // 13. Pure Kernel Skills & Content-Addressed Versions
  app.post("/v1/skills", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "skill name cannot be empty");
    const content = String(req?.content ?? "");
    const skillId = req.skill_id || nextId("sk");
    const now = Date.now();
    const sha = await sha256Hex(content);
    const blobKey = `${principal.workspaceId}/skills/${sha}`;
    await putKernelBlob(storage, getBlobPort(c), principal.workspaceId, "skill", blobKey, sha, content, now);
    const saved = await storage.upsertSkillVersion({
      workspace_id: principal.workspaceId,
      skill_id: skillId,
      name,
      blob_key: blobKey,
      sha256: sha,
      now_ms: now,
    });
    return jsonResp(saved, saved.version.version === 1 ? 201 : 200);
  });

  app.get("/v1/skills", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listSkills(principal.workspaceId);
    return jsonResp({ data });
  });

  app.get("/v1/skills/:skillId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sk = await storage.getSkill(principal.workspaceId, c.req.param("skillId"));
    if (!sk) return errorResp(404, "not_found", "skill not found");
    return jsonResp(sk);
  });

  app.delete("/v1/skills/:skillId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const skillId = c.req.param("skillId");
    const deleted = await storage.deleteSkill(principal.workspaceId, skillId);
    if (!deleted) return errorResp(404, "not_found", "skill not found");
    return jsonResp({ id: skillId, type: "skill_deleted", deleted: true });
  });

  app.get("/v1/skills/:skillId/versions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listSkillVersions(principal.workspaceId, c.req.param("skillId"));
    return jsonResp({ data });
  });

  app.post("/v1/skills/:skillId/versions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const skillId = c.req.param("skillId");
    const existing = await storage.getSkill(principal.workspaceId, skillId);
    if (!existing) return errorResp(404, "not_found", "skill not found");
    const req = await c.req.json().catch(() => ({}));
    const content = String(req?.content ?? "");
    const name = String(req?.name || existing.name).trim() || existing.name;
    const now = Date.now();
    const sha = await sha256Hex(content);
    const blobKey = `${principal.workspaceId}/skills/${sha}`;
    await putKernelBlob(storage, getBlobPort(c), principal.workspaceId, "skill", blobKey, sha, content, now);
    const saved = await storage.upsertSkillVersion({
      workspace_id: principal.workspaceId,
      skill_id: skillId,
      name,
      blob_key: blobKey,
      sha256: sha,
      now_ms: now,
    });
    return jsonResp(saved, 201);
  });

  app.get("/v1/skills/:skillId/versions/:version", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const ver = await storage.getSkillVersion(
      principal.workspaceId,
      c.req.param("skillId"),
      Number(c.req.param("version")),
    );
    if (!ver) return errorResp(404, "not_found", "skill version not found");
    return jsonResp(ver);
  });

  app.get("/v1/skills/:skillId/versions/:version/content", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const ver = await storage.getSkillVersion(
      principal.workspaceId,
      c.req.param("skillId"),
      Number(c.req.param("version")),
    );
    if (!ver) return errorResp(404, "not_found", "skill version not found");
    const content = await getKernelBlobUtf8(
      storage,
      getBlobPort(c),
      principal.workspaceId,
      "skill",
      ver.blob_key,
      ver.sha256,
    );
    if (content === null) return errorResp(404, "blob_not_found", "skill version content not found");
    return new Response(content, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8", ...CORS_HEADERS },
    });
  });

  app.delete("/v1/skills/:skillId/versions/:version", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const skillId = c.req.param("skillId");
    const version = Number(c.req.param("version"));
    const deleted = await storage.deleteSkillVersion(principal.workspaceId, skillId, version);
    if (!deleted) return errorResp(404, "not_found", "skill version not found");
    return jsonResp({ skill_id: skillId, version, type: "skill_version_deleted", deleted: true });
  });

  // 14. Pure Kernel Files & Content-Addressed Blob Preview
  app.post("/v1/files", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const filename = String(req?.filename ?? "").trim();
    if (!filename) return errorResp(400, "invalid_request", "filename cannot be empty");
    const content = String(req?.content ?? "");
    const mimeType = String(req?.mime_type || "text/plain").trim() || "text/plain";
    const fileId = req.file_id || nextId("file");
    const now = Date.now();
    const sha = await sha256Hex(content);
    const blobKey = `${principal.workspaceId}/files/${sha}`;
    const sizeBytes = await putKernelBlob(
      storage,
      getBlobPort(c),
      principal.workspaceId,
      "file",
      blobKey,
      sha,
      content,
      now,
    );
    const record = await storage.createFile({
      workspace_id: principal.workspaceId,
      file_id: fileId,
      filename,
      mime_type: mimeType,
      size_bytes: sizeBytes,
      blob_key: blobKey,
      sha256: sha,
      created_at_ms: now,
    });
    return jsonResp(record, 201);
  });

  app.get("/v1/files", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listFiles(principal.workspaceId);
    return jsonResp({ data });
  });

  app.get("/v1/files/:fileId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const file = await storage.getFile(principal.workspaceId, c.req.param("fileId"));
    if (!file) return errorResp(404, "not_found", "file not found");
    const inc = (new URL(c.req.url).searchParams.get("include_content") || "").toLowerCase();
    if (inc !== "true" && inc !== "1") {
      return jsonResp(file);
    }
    const content = await getKernelBlobUtf8(
      storage,
      getBlobPort(c),
      principal.workspaceId,
      "file",
      file.blob_key,
      file.sha256,
    );
    return jsonResp({ file, content });
  });

  app.get("/v1/files/:fileId/content", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const file = await storage.getFile(principal.workspaceId, c.req.param("fileId"));
    if (!file) return errorResp(404, "not_found", "file not found");
    const content = await getKernelBlobUtf8(
      storage,
      getBlobPort(c),
      principal.workspaceId,
      "file",
      file.blob_key,
      file.sha256,
    );
    if (content === null) return errorResp(404, "blob_not_found", "file content not found");
    return new Response(content, {
      status: 200,
      headers: { "content-type": file.mime_type || "application/octet-stream", ...CORS_HEADERS },
    });
  });

  app.delete("/v1/files/:fileId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const fileId = c.req.param("fileId");
    const deleted = await storage.deleteFile(principal.workspaceId, fileId);
    if (!deleted) return errorResp(404, "not_found", "file not found");
    return jsonResp({ id: fileId, type: "file_deleted", deleted: true });
  });

  // 15. Pure Kernel Memory Stores, Optimistic CAS Writes & Audit Redaction (`INV-S12`)
  const createMemoryStoreHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "memory store name cannot be empty");
    const description =
      typeof req?.description === "string" && req.description.trim()
        ? req.description.trim()
        : null;
    const now = Date.now();
    const record = await storage.createMemoryStore({
      workspace_id: principal.workspaceId,
      store_id: req.store_id || nextId("ms"),
      name,
      description,
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp(record, 201);
  };
  const listMemoryStoresHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listMemoryStores(principal.workspaceId);
    return jsonResp({ data });
  };
  const getMemoryStoreHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const st = await storage.getMemoryStore(principal.workspaceId, c.req.param("storeId"));
    if (!st) return errorResp(404, "memory_store_not_found", "memory store not found");
    return jsonResp(st);
  };
  const updateMemoryStoreHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const updated = await storage.updateMemoryStore(principal.workspaceId, c.req.param("storeId"), req, Date.now());
    if (!updated) return errorResp(404, "memory_store_not_found", "memory store not found");
    return jsonResp(updated);
  };
  const deleteMemoryStoreHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const storeId = c.req.param("storeId");
    const deleted = await storage.deleteMemoryStore(principal.workspaceId, storeId);
    if (!deleted) return errorResp(404, "memory_store_not_found", "memory store not found");
    return jsonResp({ id: storeId, type: "memory_store_deleted", deleted: true });
  };
  const getMemoryByIdHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const found = await storage.getMemoryById(
      principal.workspaceId,
      c.req.param("storeId"),
      c.req.param("memoryId"),
    );
    if (!found) return errorResp(404, "not_found", "memory not found");
    return jsonResp(found);
  };
  const deleteMemoryHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const storeId = c.req.param("storeId");
    const memoryId = c.req.param("memoryId");
    const deleted = await storage.deleteMemory(principal.workspaceId, storeId, memoryId);
    if (!deleted) return errorResp(404, "not_found", "memory not found");
    return jsonResp({ id: memoryId, store_id: storeId, type: "memory_deleted", deleted: true });
  };
  const writeMemoryHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const storeId = c.req.param("storeId");
    if (!(await storage.memoryStoreExists(principal.workspaceId, storeId))) {
      return errorResp(404, "memory_store_not_found", "memory store not found");
    }
    const req = await c.req.json().catch(() => ({}));
    let normPath;
    try {
      normPath = normalizeMemoryPath(req?.path);
    } catch (err) {
      return errorResp(400, "invalid_memory_path", String(err.message || err));
    }
    const content = String(req?.content ?? "");
    const bytes = TEXT_ENCODER.encode(content);
    const sha = await sha256Hex(bytes);
    const expectedVersion =
      req?.expected_version !== undefined && req?.expected_version !== null
        ? Number(req.expected_version)
        : null;
    const written = await storage.writeMemoryCas({
      workspace_id: principal.workspaceId,
      store_id: storeId,
      candidate_memory_id: nextId("mem"),
      version_id: nextId("mver"),
      path: normPath,
      content,
      content_sha256: sha,
      size_bytes: bytes.byteLength,
      expected_version: expectedVersion,
      now_ms: Date.now(),
    });
    return jsonResp(written, written.memory.version === 1 ? 201 : 200);
  };
  const listOrGetMemoriesHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const storeId = c.req.param("storeId");
    const rawPath = new URL(c.req.url).searchParams.get("path");
    if (rawPath !== null) {
      let normPath;
      try {
        normPath = normalizeMemoryPath(rawPath);
      } catch (err) {
        return errorResp(400, "invalid_memory_path", String(err.message || err));
      }
      const found = await storage.getMemoryByPath(principal.workspaceId, storeId, normPath);
      if (!found) return errorResp(404, "not_found", "memory path not found");
      return jsonResp(found);
    }
    const data = await storage.listMemories(principal.workspaceId, storeId);
    return jsonResp({ data });
  };
  const listMemoryVersionsHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listMemoryVersions(
      principal.workspaceId,
      c.req.param("storeId"),
      c.req.param("memoryId"),
    );
    return jsonResp({ data });
  };
  const redactMemoryVersionHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const redacted = await storage.redactMemoryVersion(
      principal.workspaceId,
      c.req.param("storeId"),
      c.req.param("versionId"),
      Date.now(),
    );
    if (!redacted) return errorResp(404, "not_found", "memory version not found");
    return jsonResp(redacted);
  };

  for (const base of ["/v1/memory-stores", "/v1/memory_stores"]) {
    app.post(base, createMemoryStoreHandler);
    app.get(base, listMemoryStoresHandler);
    app.get(`${base}/:storeId`, getMemoryStoreHandler);
    app.post(`${base}/:storeId`, updateMemoryStoreHandler);
    app.patch(`${base}/:storeId`, updateMemoryStoreHandler);
    app.delete(`${base}/:storeId`, deleteMemoryStoreHandler);
    app.post(`${base}/:storeId/memories`, writeMemoryHandler);
    app.get(`${base}/:storeId/memories`, listOrGetMemoriesHandler);
    app.get(`${base}/:storeId/memories/:memoryId`, getMemoryByIdHandler);
    app.delete(`${base}/:storeId/memories/:memoryId`, deleteMemoryHandler);
    app.get(`${base}/:storeId/memories/:memoryId/versions`, listMemoryVersionsHandler);
    app.post(`${base}/:storeId/versions/:versionId/redact`, redactMemoryVersionHandler);
  }
}
