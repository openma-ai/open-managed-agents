import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeApiKeyAuthPluginLayer, makeConsoleApiClient } from "../src/index.ts";

describe("Console v2 Engine Effect-TS API Client", () => {
  let server: Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("lists and creates agents, sessions, and bonds with AuthPlugin headers", async () => {
    const agents: unknown[] = [];
    const sessions: unknown[] = [];
    const seenKeys: string[] = [];

    server = createServer(async (req, res) => {
      seenKeys.push(String(req.headers["x-api-key"] ?? ""));
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

      if (req.method === "POST" && req.url === "/v1/agents") {
        const rec = {
          workspace_id: "default",
          agent_id: body.agent_id ?? "agt_1",
          name: body.name,
          version: 1,
          provider: body.provider,
          model: body.model,
          harness: body.harness,
          spec: body.spec ?? {},
          created_at_ms: 1000,
          updated_at_ms: 1000,
        };
        agents.push(rec);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify(rec));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/agents") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: agents }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/sessions") {
        const rec = {
          workspace_id: "default",
          session_id: body.session_id ?? "sess_1",
          agent_id: body.agent_id,
          agent_version: 1,
          config: body.config ?? {},
          status: "idle",
          created_at_ms: 2000,
          updated_at_ms: 2000,
        };
        sessions.push(rec);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify(rec));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/sessions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: sessions }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/bonds") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                workspace_id: "default",
                bond_id: "bond_env_1",
                kind: "environment",
                endpoint: "http://127.0.0.1:9001",
                config: {},
                status: "active",
                created_at_ms: 3000,
                updated_at_ms: 3000,
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/v1/sessions/sess_1/events")) {
        const u = new URL(req.url, "http://127.0.0.1");
        const page = u.searchParams.get("page");
        res.writeHead(200, { "content-type": "application/json" });
        if (!page) {
          res.end(
            JSON.stringify({
              data: [
                {
                  workspace_id: "default",
                  session_id: "sess_1",
                  thread_id: "main",
                  thread_seq: 1,
                  event_id: "sevt_p1",
                  event_type: "user.message",
                  payload: { text: "one" },
                  created_at_ms: 2100,
                },
              ],
              has_more: true,
              next_page: "oma_p1_p1",
              cursor: "oma_p1_p1",
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              data: [
                {
                  workspace_id: "default",
                  session_id: "sess_1",
                  thread_id: "main",
                  thread_seq: 2,
                  event_id: "sevt_p2",
                  event_type: "agent.message",
                  payload: { text: "two" },
                  created_at_ms: 2200,
                },
              ],
              has_more: false,
              cursor: "oma_p1_p2",
            }),
          );
        }
        return;
      }
      if (req.method === "POST" && req.url === "/v1/sessions/sess_1/compact") {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ head: { base_seq: 1 }, events: [] }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/vaults") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            workspace_id: "default",
            vault_id: body.vault_id ?? "vlt_1",
            name: body.name,
            created_at_ms: 4000,
            updated_at_ms: 4000,
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/vaults/vlt_1/credentials") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            workspace_id: "default",
            vault_id: "vlt_1",
            credential_id: body.credential_id ?? "cred_1",
            kind: body.kind,
            display_name: body.display_name,
            created_at_ms: 4010,
            updated_at_ms: 4010,
          }),
        );
        return;
      }
      if (req.method === "DELETE" && req.url === "/v1/vaults/vlt_1/credentials/cred_1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ deleted: true, mcp_servers_invalidated: 1 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const client = makeConsoleApiClient({ baseUrl: `http://127.0.0.1:${port}` });
    const authLayer = makeApiKeyAuthPluginLayer({ apiKey: "oma_client_test" });

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const createdAgent = yield* client.createAgent({
          name: "Shielded Coder",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        });
        const agentList = yield* client.listAgents;
        const createdSession = yield* client.createSession({ agent_id: createdAgent.agent_id });
        const sessionList = yield* client.listSessions;
        const bondList = yield* client.listBonds;
        const pageOne = yield* client.listSessionEventsPage(createdSession.session_id, {
          limit: 1,
        });
        const allEvents = yield* client.listSessionEvents(createdSession.session_id, { limit: 1 });
        const compacted = yield* client.compactSession(createdSession.session_id, {
          reason: "test",
        });
        const vault = yield* client.createVault({ vault_id: "vlt_1", name: "Prod Vault" });
        const cred = yield* client.upsertCredential(vault.vault_id, {
          credential_id: "cred_1",
          kind: "bearer",
          display_name: "Token",
          secret: { token: "secret_never_echoed" },
        });
        const deleted = yield* client.deleteCredential(vault.vault_id, cred.credential_id);
        return {
          createdAgent,
          agentList,
          createdSession,
          sessionList,
          bondList,
          pageOne,
          allEvents,
          compacted,
          vault,
          cred,
          deleted,
        };
      }).pipe(Effect.provide(authLayer)),
    );

    expect(out.agentList).toHaveLength(1);
    expect(out.agentList[0]?.name).toBe("Shielded Coder");
    expect(out.sessionList).toHaveLength(1);
    expect(out.vault.vault_id).toBe("vlt_1");
    expect(out.cred.credential_id).toBe("cred_1");
    expect(out.deleted.mcp_servers_invalidated).toBe(1);
    expect(out.sessionList[0]?.agent_id).toBe(out.createdAgent.agent_id);
    expect(out.pageOne.has_more).toBe(true);
    expect(out.pageOne.next_page).toBe("oma_p1_p1");
    expect(out.allEvents.map((e) => e.event_id)).toEqual(["sevt_p1", "sevt_p2"]);
    expect(out.bondList[0]?.bond_id).toBe("bond_env_1");
    expect(seenKeys.every((k) => k === "oma_client_test")).toBe(true);
  });

  it("supports environments, environment_builds (including Dockerfile text), governance quota/pricing, and workflow_runs", async () => {
    const seenMethods: string[] = [];

    server = createServer(async (req, res) => {
      seenMethods.push(`${req.method} ${req.url}`);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

      if (req.method === "POST" && req.url === "/v1/environments") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "env_1",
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
            created_at_ms: 100,
            updated_at_ms: 100,
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/environment_builds") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "envb_1",
            type: "environment_build",
            workspace_id: "default",
            environment_id: body.environment_id,
            parent_build_id: null,
            strategy: "build_kit_first",
            backend: "build_kit",
            status: "building",
            top_layer_key: "sha256_top",
            parent_layer_key: "sha256_base",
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
            ],
            github_repos: [],
            artifact_ref: null,
            secrets_scrubbed: false,
            build_epoch: 1,
            cache_hits: 0,
            metadata: {},
            created_at_ms: 200,
            updated_at_ms: 200,
            single_flight_deduped: false,
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/v1/environment_builds/envb_1/dockerfile") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("# syntax=docker/dockerfile:1.7\nFROM openma-base:latest AS l0_base\n");
        return;
      }
      if (req.method === "PUT" && req.url === "/v1/governance/quota") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            workspace_id: "default",
            policy: body,
            usage: { spent_cost_picodollars: 0, total_tokens: 0, active_sessions: 0 },
            admission: { decision: "allow", remaining_cost_picodollars: body.max_cost_picodollars },
          }),
        );
        return;
      }
      if (req.method === "PUT" && req.url === "/v1/governance/pricing") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            workspace_id: "default",
            unit: "picodollars_per_token",
            overrides: body.overrides,
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/workflow_runs") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "wfr_1",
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
            created_at_ms: 300,
            updated_at_ms: 300,
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/workflow_runs/wfr_1/complete") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "wfr_1",
            type: "workflow_run",
            workspace_id: "default",
            workflow_id: "wf_ci",
            session_id: "sess_1",
            thread_id: "main",
            status: "completed",
            dispatched: true,
            result_unread: false,
            wakes_emitted: 1,
            wake_event_id: "sevt_wake_1",
            input: {},
            output: body.output,
            metadata: {},
            created_at_ms: 300,
            updated_at_ms: 350,
            completed_at_ms: 350,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const client = makeConsoleApiClient({ baseUrl: `http://127.0.0.1:${port}` });
    const authLayer = makeApiKeyAuthPluginLayer({ apiKey: "oma_wave3_test" });

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const env = yield* client.createEnvironment({
          name: "Rust BuildKit Sandbox",
          prep_strategy: "build_kit_first",
        });
        const build = yield* client.createEnvironmentBuild({ environment_id: env.id });
        const dockerfile = yield* client.getEnvironmentBuildDockerfile(build.id);
        const quota = yield* client.setWorkspaceQuota({
          max_cost_picodollars: 5_000_000_000_000,
          soft_warning_ratio_bps: 8000,
        });
        const pricing = yield* client.setWhiteBoxPricing({
          "anthropic:claude-sonnet-4-6": {
            input_per_token: 3_000_000,
            output_per_token: 15_000_000,
            cache_read_per_token: 300_000,
            cache_creation_per_token: 3_750_000,
          },
        });
        const run = yield* client.createWorkflowRun({
          workflow_id: "wf_ci",
          session_id: "sess_1",
          start_immediately: true,
        });
        const done = yield* client.completeWorkflowRun(run.id, { output: { passed: true } });
        return { env, build, dockerfile, quota, pricing, run, done };
      }).pipe(Effect.provide(authLayer)),
    );

    expect(out.env.id).toBe("env_1");
    expect(out.build.backend).toBe("build_kit");
    expect(out.dockerfile).toContain("# syntax=docker/dockerfile:1.7");
    expect(out.quota.admission.decision).toBe("allow");
    expect(out.pricing.overrides["anthropic:claude-sonnet-4-6"]?.input_per_token).toBe(3_000_000);
    expect(out.done.wakes_emitted).toBe(1);
    expect(out.done.wake_event_id).toBe("sevt_wake_1");
    expect(seenMethods).toContain("PUT /v1/governance/quota");
    expect(seenMethods).toContain("PUT /v1/governance/pricing");
  });
});
