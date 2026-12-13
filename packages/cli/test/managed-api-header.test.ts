import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const servers: ReturnType<typeof createServer>[] = [];

async function runCli(baseURL: string, ...args: string[]) {
  return execFileAsync(process.execPath, ["--import", "tsx", entry, ...args], {
    env: { ...process.env, OMA_BASE_URL: baseURL, OMA_API_KEY: "cli-contract-key" },
  });
}

async function listen(
  handler: Parameters<typeof createServer>[0],
): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind TCP");
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    ),
  ));
});

async function findClosedNonEphemeralPort(): Promise<number> {
  // Stay below both Linux (32768+) and macOS (49152+) OS ephemeral ranges and
  // outside WHATWG Fetch's bad-port list so parallel `listen(0)` test servers
  // never reuse this closed port before the CLI child process connects.
  const start = 29_000 + Math.floor(Math.random() * 900);
  for (let offset = 0; offset < 50; offset++) {
    const port = start + offset;
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      return port;
    } catch {
      server.close();
    }
  }
  throw new Error("could not find an unbound loopback port in 29000-29950");
}

describe("Managed Agents CLI transport", () => {
  it("advertises POST CLI OAuth instead of the removed GET authorize endpoint", async () => {
    const result = await runCli("https://cp.example.test", "api", "mcp");
    expect(result.stdout).toContain("POST   /v1/oma/oauth/cli/authorize");
    expect(result.stdout).not.toContain("GET    /v1/oma/oauth/authorize");
  });

  it("surfaces the socket error code when agents list cannot reach the server", async () => {
    const port = await findClosedNonEphemeralPort();
    await expect(runCli(`http://127.0.0.1:${port}`, "agents", "list")).rejects.toMatchObject({
      stderr: expect.stringContaining("ECONNREFUSED"),
    });
  });

  it("connects using authenticated CLI POSTs without a local callback or browser credentials", async () => {
    const calls: Array<{ method: string; url: string; key: string | undefined; body: unknown }> = [];
    const baseURL = await listen(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      calls.push({ method: request.method!, url: request.url!, key: request.headers["x-api-key"] as string | undefined, body: JSON.parse(raw) });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(request.url?.endsWith("authorize") ? { authorization_url: "https://provider.example.test/authorize?state=sealed", flow_id: "flow_1", claim_token: "private-claim", interval_seconds: 2, expires_at: new Date(Date.now() + 60000).toISOString() } : { status: "ready", credential_id: "cred_connected" }));
    });
    const result = await execFileAsync(process.execPath, ["--import", "tsx", entry, "connect", "https://mcp.example.test/mcp", "--vault", "vlt_1"], { env: { ...process.env, PATH: "", OMA_BASE_URL: baseURL, OMA_API_KEY: "cli-contract-key" } });
    expect(calls).toEqual([
      { method: "POST", url: "/v1/oma/oauth/cli/authorize", key: "cli-contract-key", body: { vault_id: "vlt_1", mcp_server_url: "https://mcp.example.test/mcp" } },
      { method: "POST", url: "/v1/oma/oauth/cli/result", key: "cli-contract-key", body: { flow_id: "flow_1", claim_token: "private-claim" } },
    ]);
    expect(result.stdout).toContain("Connected (cred_connected)");
    expect(result.stdout).not.toContain("private-claim");
    expect(result.stdout).not.toContain("cli-contract-key");
  });

  it("sends the official Managed Agents beta header on v1 commands", async () => {
    let receivedBeta: string | undefined;
    const baseURL = await listen((request, response) => {
      receivedBeta = request.headers["anthropic-beta"];
      if (receivedBeta !== "managed-agents-2026-04-01") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "missing managed agents beta" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [], has_more: false, next_page: null }));
    });
    const result = await runCli(baseURL, "agents", "list");

    expect(result.stdout).toContain("No agents");
    expect(receivedBeta).toBe("managed-agents-2026-04-01");
  });

  it("keeps agents list machine-readable in json mode even when the page is empty", async () => {
    const baseURL = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [], has_more: false, next_page: null }));
    });

    const result = await runCli(baseURL, "agents", "list", "--json");

    expect(JSON.parse(result.stdout)).toEqual({
      data: [],
      has_more: false,
      next_page: null,
    });
  });

  it("prints the complete agents page in json mode", async () => {
    const page = {
      data: [{
        id: "agent_123",
        type: "agent",
        name: "Contract agent",
        model: { id: "deepseek-v4-pro" },
        created_at: "2026-09-01T00:00:00Z",
      }],
      has_more: false,
      next_page: null,
    };
    const baseURL = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(page));
    });

    const result = await runCli(baseURL, "agents", "list", "--json");

    expect(JSON.parse(result.stdout)).toEqual(page);
  });

  it("archives agents with the official action endpoint", async () => {
    let requestShape = "";
    const baseURL = await listen((request, response) => {
      requestShape = `${request.method} ${request.url}`;
      if (requestShape !== "POST /v1/agents/agent_123/archive") {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "wrong route" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "agent_123", type: "agent", archived_at: "2026-09-01T00:00:00Z" }));
    });

    const result = await runCli(baseURL, "agents", "delete", "agent_123");

    expect(requestShape).toBe("POST /v1/agents/agent_123/archive");
    expect(result.stdout).toContain("Agent archived: agent_123");
  });

  it("creates sessions with an official versioned agent reference", async () => {
    let sessionBody: unknown;
    const baseURL = await listen((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.method === "GET" && request.url === "/v1/agents/agent_123") {
        response.end(JSON.stringify({ id: "agent_123", type: "agent", version: 7 }));
        return;
      }
      if (request.method === "POST" && request.url === "/v1/sessions") {
        let raw = "";
        request.on("data", (chunk) => raw += chunk);
        request.on("end", () => {
          sessionBody = JSON.parse(raw);
          response.end(JSON.stringify({ id: "session_123", type: "session" }));
        });
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "wrong route" }));
    });

    const result = await runCli(
      baseURL,
      "sessions", "create", "--agent", "agent_123", "--env", "env_123", "--title", "Contract",
    );

    expect(sessionBody).toEqual({
      agent: { type: "agent", id: "agent_123", version: 7 },
      environment_id: "env_123",
      title: "Contract",
    });
    expect(result.stdout).toContain("Session created: session_123");
  });

  it("chats by subscribing to the official event stream before sending a user event", async () => {
    let streamURL: URL | undefined;
    let streamResponse: Parameters<Parameters<typeof createServer>[0]>[1] | undefined;
    let sentBody: unknown;
    const baseURL = await listen((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (
        request.method === "GET"
        && url.pathname === "/v1/sessions/session_123/events/stream"
      ) {
        streamURL = url;
        streamResponse = response;
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });
        response.flushHeaders();
        return;
      }

      if (
        request.method === "POST"
        && url.pathname === "/v1/sessions/session_123/events"
      ) {
        let raw = "";
        request.on("data", (chunk) => raw += chunk);
        request.on("end", () => {
          sentBody = JSON.parse(raw);
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({
            data: [{
              id: "event_user_01",
              type: "user.message",
              content: [{ type: "text", text: "Reply exactly E2E_OK." }],
              processed_at: "2026-09-01T00:00:00.000Z",
            }],
          }));
          streamResponse?.write(
            `event: event_start\ndata: ${JSON.stringify({
              type: "event_start",
              event: { id: "event_agent_01", type: "agent.message" },
            })}\n\n`,
          );
          streamResponse?.write(
            `event: event_delta\ndata: ${JSON.stringify({
              type: "event_delta",
              event_id: "event_agent_01",
              delta: {
                type: "content_delta",
                content: { type: "text", text: "E2E_OK" },
                index: 0,
              },
            })}\n\n`,
          );
          streamResponse?.write(
            `event: agent.message\ndata: ${JSON.stringify({
              id: "event_agent_01",
              type: "agent.message",
              content: [{ type: "text", text: "E2E_OK" }],
              processed_at: "2026-09-01T00:00:01.000Z",
            })}\n\n`,
          );
          streamResponse?.end(
            `event: session.status_idle\ndata: ${JSON.stringify({
              id: "event_idle_01",
              type: "session.status_idle",
              stop_reason: { type: "end_turn" },
              processed_at: "2026-09-01T00:00:01.000Z",
            })}\n\n`,
          );
        });
        return;
      }

      response.statusCode = 404;
      response.end(JSON.stringify({ error: "wrong route" }));
    });

    const result = await runCli(
      baseURL,
      "sessions", "chat", "session_123", "Reply", "exactly", "E2E_OK.",
    );

    expect(streamURL?.searchParams.getAll("event_deltas[]")).toEqual([
      "agent.message",
      "agent.thinking",
    ]);
    expect(sentBody).toEqual({
      events: [{
        type: "user.message",
        content: [{ type: "text", text: "Reply exactly E2E_OK." }],
      }],
    });
    expect(result.stdout).toBe("E2E_OK\n");
  });

  it("renders the official nested session agent reference", async () => {
    const baseURL = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        data: [{
          id: "session_123",
          type: "session",
          title: "Official session",
          status: "idle",
          agent: { type: "agent", id: "agent_123", version: 7 },
          created_at: "2026-09-01T00:00:00Z",
        }],
        has_more: false,
        next_page: null,
      }));
    });

    const result = await runCli(baseURL, "sessions", "list");

    expect(result.stdout).toContain("agent_123");
  });
});
