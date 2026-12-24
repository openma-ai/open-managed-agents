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
});
