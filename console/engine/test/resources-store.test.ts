import { describe, expect, it } from "vitest";
import {
  createKernelResourcesStore,
  formatPicodollarsUsd,
  makeApiKeyAuthPluginLayer,
} from "../src/index.ts";

describe("KernelResourcesStore (Effect-TS headless CRUD)", () => {
  it("formats fixed-point picodollars accurately without float drift", () => {
    expect(formatPicodollarsUsd(0)).toBe("$0.000000");
    expect(formatPicodollarsUsd(2_500_000_000)).toBe("$0.002500");
    expect(formatPicodollarsUsd(1_250_000_000_000)).toBe("$1.2500");
  });

  it("drives full Vault, Memory, Skill, File, Usage, Compact & Offload CRUD over mocked HTTP", async () => {
    const seenAuth: string[] = [];
    const routes: Array<{ method: string; path: string; body?: unknown }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      seenAuth.push(headers.get("x-api-key") ?? "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      routes.push({ method, path: `${url.pathname}${url.search}`, body });

      const json = (payload: unknown, status = 200) =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { "content-type": "application/json" },
        });

      if (method === "GET" && url.pathname === "/v1/vaults") {
        return json({ data: [{ workspace_id: "default", vault_id: "vlt_1", name: "Prod", created_at_ms: 1, updated_at_ms: 1 }] });
      }
      if (method === "POST" && url.pathname === "/v1/vaults") {
        return json({ workspace_id: "default", vault_id: "vlt_2", name: body.name, created_at_ms: 2, updated_at_ms: 2 }, 201);
      }
      if (method === "POST" && url.pathname === "/v1/vaults/vlt_2/credentials") {
        return json({ workspace_id: "default", vault_id: "vlt_2", credential_id: "cred_1", kind: body.kind, display_name: body.display_name, created_at_ms: 3, updated_at_ms: 3 }, 201);
      }
      if (method === "DELETE" && url.pathname === "/v1/vaults/vlt_2/credentials/cred_1") {
        return json({ deleted: true, mcp_servers_invalidated: 2 });
      }
      if (method === "GET" && url.pathname === "/v1/memory-stores") {
        return json({ data: [] });
      }
      if (method === "POST" && url.pathname === "/v1/memory-stores") {
        return json({ workspace_id: "default", store_id: "ms_1", name: body.name, description: body.description ?? null, created_at_ms: 4, updated_at_ms: 4 }, 201);
      }
      if (method === "POST" && url.pathname === "/v1/memory-stores/ms_1/memories") {
        return json({
          memory: { workspace_id: "default", store_id: "ms_1", memory_id: "mem_1", path: body.path, content_sha256: "abc", size_bytes: body.content.length, version: 1, updated_at_ms: 5 },
          version: { workspace_id: "default", store_id: "ms_1", memory_id: "mem_1", version_id: "mver_1", version: 1, content_sha256: "abc", inline_content: body.content, redacted_at_ms: null, created_at_ms: 5 },
        }, 201);
      }
      if (method === "POST" && url.pathname === "/v1/memory-stores/ms_1/versions/mver_1/redact") {
        return json({ workspace_id: "default", store_id: "ms_1", memory_id: "mem_1", version_id: "mver_1", version: 1, content_sha256: null, inline_content: null, redacted_at_ms: 6, created_at_ms: 5 });
      }
      if (method === "GET" && url.pathname === "/v1/skills") {
        return json({ data: [] });
      }
      if (method === "POST" && url.pathname === "/v1/skills") {
        return json({
          skill: { workspace_id: "default", skill_id: "sk_1", name: body.name, latest_version: 1, created_at_ms: 7, updated_at_ms: 7 },
          version: { workspace_id: "default", skill_id: "sk_1", version: 1, blob_key: "default/skills/h1", sha256: "h1", created_at_ms: 7 },
        }, 201);
      }
      if (method === "GET" && url.pathname === "/v1/files") {
        return json({ data: [] });
      }
      if (method === "POST" && url.pathname === "/v1/files") {
        return json({ workspace_id: "default", file_id: "file_1", filename: body.filename, mime_type: body.mime_type, size_bytes: body.content.length, blob_key: "default/files/h2", sha256: "h2", created_at_ms: 8 }, 201);
      }
      if (method === "GET" && url.pathname === "/v1/files/file_1") {
        return json({
          file: { workspace_id: "default", file_id: "file_1", filename: "notes.md", mime_type: "text/markdown", size_bytes: 5, blob_key: "default/files/h2", sha256: "h2", created_at_ms: 8 },
          content: "hello",
        });
      }
      if (method === "GET" && url.pathname === "/v1/usage") {
        return json({
          data: [
            { workspace_id: "default", usage_event_id: "u_1", session_id: "sess_1", thread_id: "main", provider: "anthropic", model: "MiniMax-M4", input_tokens: 120, output_tokens: 45, cost_picodollars: 900_000_000, created_at_ms: 9 },
          ],
        });
      }
      if (method === "POST" && url.pathname === "/v1/sessions/sess_1/threads/main/offload") {
        return json({ offloaded: true, operation: "active", archived_events: 6, gc_deleted_rows: 6 });
      }
      return json({ error: { code: "not_found", message: url.pathname } }, 404);
    };

    const authLayer = makeApiKeyAuthPluginLayer({ apiKey: "oma_test_secret_key" });
    const store = createKernelResourcesStore({
      authLayer,
      apiBaseUrl: "http://127.0.0.1:8787",
      fetchImpl: mockFetch,
    });

    await store.refreshAll();
    expect(store.getState().vaults).toHaveLength(1);
    expect(store.getState().usage.totals.input_tokens).toBe(120);
    expect(store.getState().usage.totals.cost_picodollars).toBe(900_000_000);

    const vault = await store.createVault({ name: "Staging" });
    expect(vault?.vault_id).toBe("vlt_2");

    const cred = await store.upsertCredential("vlt_2", {
      kind: "bearer",
      display_name: "GitHub Token",
      secret: { token: "ghp_secret" },
    });
    expect(cred?.credential_id).toBe("cred_1");
    expect(await store.deleteCredential("vlt_2", "cred_1")).toBe(true);
    expect(store.getState().notice).toContain("invalidated 2 MCP server");

    const ms = await store.createMemoryStore({ name: "Workspace Notes" });
    expect(ms?.store_id).toBe("ms_1");
    const mem = await store.writeMemory("ms_1", { path: "arch/design.md", content: "v2 spec" });
    expect(mem?.version).toBe(1);
    const redacted = await store.redactMemoryVersion("ms_1", "mem_1", "mver_1");
    expect(redacted?.inline_content).toBeNull();
    expect(redacted?.redacted_at_ms).toBe(6);

    const skill = await store.upsertSkill({ name: "Deploy Helper", content: "# Deploy" });
    expect(skill?.latest_version).toBe(1);

    const file = await store.createFile({ filename: "notes.md", mime_type: "text/markdown", content: "hello" });
    expect(file?.file_id).toBe("file_1");
    expect(await store.loadFileContent("file_1")).toBe("hello");

    const offload = await store.offloadThread("sess_1", { mode: "active" });
    expect(offload?.offloaded).toBe(true);
    expect(seenAuth.every((k) => k === "oma_test_secret_key")).toBe(true);
    expect(routes.length).toBeGreaterThanOrEqual(12);
  });
});
