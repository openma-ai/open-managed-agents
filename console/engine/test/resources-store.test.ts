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

  it("drives Environments, Environment Builds (Single-Flight + Materialize + Invalidate + Dockerfile), Governance & Workflow Runs", async () => {
    let buildCounter = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const json = (payload: unknown, status = 200) =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { "content-type": "application/json" },
        });

      if (method === "GET" && url.pathname === "/v1/environments") {
        return json({ data: [] });
      }
      if (method === "POST" && url.pathname === "/v1/environments") {
        return json(
          {
            id: "env_rust",
            type: "environment",
            workspace_id: "default",
            name: body.name,
            description: null,
            config: body.config ?? { type: "cloud" },
            metadata: {},
            scope: null,
            prep_strategy: body.prep_strategy ?? "build_kit_first",
            status: "active",
            archived_at: null,
            created_at_ms: 10,
            updated_at_ms: 10,
          },
          201,
        );
      }
      if (method === "GET" && url.pathname === "/v1/environment_builds") {
        return json({ data: [] });
      }
      if (method === "POST" && url.pathname === "/v1/environment_builds") {
        buildCounter += 1;
        const deduped = buildCounter > 1;
        return json(
          {
            id: "envb_dag_1",
            type: "environment_build",
            workspace_id: "default",
            environment_id: body.environment_id,
            parent_build_id: "envb_pkg_0",
            strategy: "build_kit_first",
            backend: "build_kit",
            status: "building",
            top_layer_key: "sha256_gh_layer",
            parent_layer_key: "sha256_pkg_layer",
            skip_layer_cache: false,
            layers: [
              {
                kind: "base_image",
                layer_key: "sha256_base",
                parent_layer_key: null,
                workspace_scope: null,
                requires_secret_scrub: false,
                descriptor: { base_image: "openma-base:latest" },
                buildkit_stage: "FROM openma-base:latest AS l0_base",
              },
              {
                kind: "github_repo_overlay",
                layer_key: "sha256_gh_layer",
                parent_layer_key: "sha256_base",
                workspace_scope: "default",
                requires_secret_scrub: true,
                descriptor: { url: "https://github.com/openma-ai/demo" },
                buildkit_stage: "FROM l0_base AS l1_repo",
              },
            ],
            github_repos: [
              {
                url: "https://github.com/openma-ai/demo",
                resolved_commit_sha: "0123456789abcdef0123456789abcdef01234567",
                mount_path: "repo",
                is_private: true,
              },
            ],
            artifact_ref: null,
            secrets_scrubbed: false,
            build_epoch: 1,
            cache_hits: deduped ? 1 : 0,
            metadata: {},
            created_at_ms: 20,
            updated_at_ms: 20,
            single_flight_deduped: deduped,
          },
          deduped ? 200 : 201,
        );
      }
      if (method === "POST" && url.pathname === "/v1/environment_builds/envb_dag_1/materialize") {
        return json({
          id: "envb_dag_1",
          type: "environment_build",
          workspace_id: "default",
          environment_id: "env_rust",
          parent_build_id: "envb_pkg_0",
          strategy: "build_kit_first",
          backend: "build_kit",
          status: "ready",
          top_layer_key: "sha256_gh_layer",
          parent_layer_key: "sha256_pkg_layer",
          skip_layer_cache: false,
          layers: [],
          github_repos: [],
          artifact_ref: "oci://local/envb_dag_1",
          secrets_scrubbed: true,
          build_epoch: 1,
          cache_hits: 1,
          metadata: {},
          created_at_ms: 20,
          updated_at_ms: 30,
          materialization: {
            backend: "build_kit",
            layers_built: 2,
            layers_hit: 0,
            single_flight_joins: 0,
          },
        });
      }
      if (method === "POST" && url.pathname === "/v1/environment_builds/envb_dag_1/invalidate") {
        return json({
          id: "envb_dag_1",
          type: "environment_build",
          workspace_id: "default",
          environment_id: "env_rust",
          strategy: "build_kit_first",
          backend: "build_kit",
          status: "gone",
          top_layer_key: "sha256_gh_layer",
          skip_layer_cache: false,
          layers: [],
          github_repos: [],
          secrets_scrubbed: true,
          build_epoch: 1,
          cache_hits: 1,
          metadata: {},
          created_at_ms: 20,
          updated_at_ms: 35,
        });
      }
      if (method === "GET" && url.pathname === "/v1/environment_builds/envb_dag_1/dockerfile") {
        return new Response("# syntax=docker/dockerfile:1.7\nFROM openma-base:latest\n", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (method === "GET" && url.pathname === "/v1/governance/quota") {
        return json({
          workspace_id: "default",
          policy: { max_cost_picodollars: 10_000_000_000_000 },
          usage: { spent_cost_picodollars: 1_000_000_000_000, total_tokens: 1000, active_sessions: 1 },
          admission: { decision: "allow", remaining_cost_picodollars: 9_000_000_000_000 },
        });
      }
      if (method === "PUT" && url.pathname === "/v1/governance/quota") {
        return json({
          workspace_id: "default",
          policy: body,
          usage: { spent_cost_picodollars: 1_000_000_000_000, total_tokens: 1000, active_sessions: 1 },
          admission: {
            decision: "deny",
            code: "budget_reached",
            reason: "workspace cost quota exceeded",
          },
        });
      }
      if (method === "GET" && url.pathname === "/v1/governance/pricing") {
        return json({
          workspace_id: "default",
          unit: "picodollars_per_token",
          picodollars_per_dollar: 1_000_000_000_000,
          overrides: {},
          defaults: {
            "anthropic:claude-sonnet-4-6": {
              input_per_token: 3_000_000,
              output_per_token: 15_000_000,
              cache_read_per_token: 300_000,
              cache_creation_per_token: 3_750_000,
            },
          },
        });
      }
      if (method === "PUT" && url.pathname === "/v1/governance/pricing") {
        return json({
          workspace_id: "default",
          unit: "picodollars_per_token",
          overrides: body.overrides,
        });
      }
      if (method === "GET" && url.pathname === "/v1/workflow_runs") {
        return json({ data: [] });
      }
      if (method === "POST" && url.pathname === "/v1/workflow_runs") {
        return json(
          {
            id: "wfr_42",
            type: "workflow_run",
            workspace_id: "default",
            workflow_id: body.workflow_id,
            session_id: body.session_id ?? null,
            thread_id: body.session_id ? "main" : null,
            status: "running",
            dispatched: true,
            result_unread: false,
            wakes_emitted: 0,
            wake_event_id: null,
            input: body.input ?? {},
            metadata: {},
            created_at_ms: 40,
            updated_at_ms: 40,
          },
          201,
        );
      }
      if (method === "POST" && url.pathname === "/v1/workflow_runs/wfr_42/complete") {
        return json({
          id: "wfr_42",
          type: "workflow_run",
          workspace_id: "default",
          workflow_id: "wf_eval",
          session_id: "sess_9",
          thread_id: "main",
          status: "completed",
          dispatched: true,
          result_unread: false,
          wakes_emitted: 1,
          wake_event_id: "sevt_wake_42",
          input: {},
          output: body.output,
          metadata: {},
          created_at_ms: 40,
          updated_at_ms: 45,
          completed_at_ms: 45,
        });
      }
      if (method === "DELETE" && url.pathname === "/v1/workflow_runs/wfr_42") {
        return json({ id: "wfr_42", type: "workflow_run_deleted", deleted: true });
      }
      return json({ data: [] });
    };

    const authLayer = makeApiKeyAuthPluginLayer({ apiKey: "oma_wave3" });
    const store = createKernelResourcesStore({
      authLayer,
      apiBaseUrl: "http://127.0.0.1:8787",
      fetchImpl: mockFetch,
    });

    await store.refreshAll();
    expect(store.getState().quota?.admission.decision).toBe("allow");

    const env = await store.createEnvironment({ name: "Rust BuildKit", prep_strategy: "build_kit_first" });
    expect(env?.id).toBe("env_rust");

    const b1 = await store.createEnvironmentBuild({ environment_id: "env_rust" });
    expect(b1?.single_flight_deduped).toBe(false);
    const b2 = await store.createEnvironmentBuild({ environment_id: "env_rust" });
    expect(b2?.single_flight_deduped).toBe(true);
    expect(b2?.cache_hits).toBe(1);

    const mat = await store.materializeEnvironmentBuild("envb_dag_1");
    expect(mat?.status).toBe("ready");
    expect(mat?.secrets_scrubbed).toBe(true);

    const df = await store.loadBuildDockerfile("envb_dag_1");
    expect(df).toContain("# syntax=docker/dockerfile:1.7");
    expect(store.getState().buildDockerfilesById["envb_dag_1"]).toContain("FROM openma-base:latest");

    const inv = await store.invalidateEnvironmentBuild("envb_dag_1");
    expect(inv?.status).toBe("gone");

    const deniedQuota = await store.saveWorkspaceQuota({ max_cost_picodollars: 500_000_000_000 });
    expect(deniedQuota?.admission.decision).toBe("deny");

    const savedPricing = await store.saveWhiteBoxPricing({
      "openai:gpt-4.1": {
        input_per_token: 2_000_000,
        output_per_token: 8_000_000,
        cache_read_per_token: 500_000,
        cache_creation_per_token: 2_000_000,
      },
    });
    expect(savedPricing?.overrides["openai:gpt-4.1"]?.output_per_token).toBe(8_000_000);
    // Preserve built-in defaults across PUT response
    expect(store.getState().pricing?.defaults?.["anthropic:claude-sonnet-4-6"]).toBeDefined();

    const wfr = await store.createWorkflowRun({
      workflow_id: "wf_eval",
      session_id: "sess_9",
      start_immediately: true,
    });
    expect(wfr?.status).toBe("running");

    const done = await store.completeWorkflowRun("wfr_42", { output: { score: 100 } });
    expect(done?.wake_event_id).toBe("sevt_wake_42");
    expect(store.getState().notice).toContain("auto-woke session");

    expect(await store.deleteWorkflowRun("wfr_42")).toBe(true);
    expect(store.getState().workflowRuns).toHaveLength(0);
  });
});
