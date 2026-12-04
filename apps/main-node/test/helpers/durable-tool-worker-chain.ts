import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { describe, expect, it } from "vitest";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  PiHarness,
  registerHarness,
  type HarnessContext,
} from "@open-managed-agents/agent-harness";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { loadNodeConfig } from "../../src/config";
import { nodeDefaults } from "../../src/components";
import { createNodeControlPlane } from "../../src/control-plane";

/**
 * Representative official Pi-harness full call chain exercising the durable
 * model-dispatcher / NodeManagedToolWorker split against a real PostgreSQL or
 * MySQL database (per AGENTS.md storage merge gate).
 */
export function registerDurableToolWorkerBackendChain(
  backend: "postgres" | "mysql",
  getConnectionUri: () => string,
  getSql: () => SqlClient,
): void {
  describe(`durable tool worker full Pi call chain (${backend})`, () => {
    it("runs parallel reads and bash strictly on NodeManagedToolWorker with admission-ordered publication", async () => {
      const dir = mkdtempSync(join(tmpdir(), `oma-tool-worker-${backend}-`));
      let inFlightReads = 0;
      let peakReads = 0;
      let releaseBothReads!: () => void;
      const bothReadsEntered = new Promise<void>((resolve) => { releaseBothReads = resolve; });
      let releaseFirstRead!: () => void;
      const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
      const dispatcherSandboxErrors: string[] = [];

      const config = loadNodeConfig({
        NODE_ENV: "test",
        AUTH_DISABLED: "1",
        PLATFORM_ROOT_SECRET: `${backend}-durable-tool-worker-secret-padded`,
        OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
        MEMORY_QUEUE: "disabled",
        DATABASE_URL: getConnectionUri(),
        AUTH_DATABASE_PATH: join(dir, "auth.db"),
        SANDBOX_WORKDIR: join(dir, "sandboxes"),
        MEMORY_BLOB_DIR: join(dir, "memories"),
        FILES_BLOB_DIR: join(dir, "files"),
        SESSION_OUTPUTS_DIR: join(dir, "outputs"),
      });

      const components = await nodeDefaults(config);
      const wrap = (target: any) => new Proxy(target, {
        get(obj, key) {
          if (key === "readFile") {
            return async (filePath: string, ...args: any[]) => {
              if (!filePath.endsWith("/first.txt") && !filePath.endsWith("/second.txt")) {
                return obj.readFile(filePath, ...args);
              }
              inFlightReads += 1;
              peakReads = Math.max(peakReads, inFlightReads);
              if (inFlightReads >= 2) releaseBothReads();
              try {
                await bothReadsEntered;
                if (filePath.endsWith("/first.txt")) {
                  await firstReadGate;
                  return `${backend}-first`;
                }
                releaseFirstRead();
                return `${backend}-second`;
              } finally {
                inFlightReads -= 1;
              }
            };
          }
          const value = Reflect.get(obj, key, obj);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      });
      const factory = components.sandbox;
      components.sandbox = async (...args: Parameters<typeof factory>) => wrap(await factory(...args));
      if (components.sessionSandboxProvider) {
        const provider = components.sessionSandboxProvider.provider;
        components.sessionSandboxProvider = {
          ...components.sessionSandboxProvider,
          provider: {
            ...provider,
            create: async (...args: Parameters<typeof provider.create>) => wrap(await provider.create(...args)),
            resume: async (...args: Parameters<typeof provider.resume>) => wrap(await provider.resume(...args)),
          },
        };
      }

      const cp = await createNodeControlPlane(components);
      await cp.start();
      const server = serve({ fetch: (req) => cp.fetch(req), hostname: "127.0.0.1", port: 0 });
      if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const request = async (path: string, body?: unknown) => {
        const res = await fetch(base + path, {
          method: body === undefined ? "GET" : "POST",
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const value = await res.json();
        expect(res.ok, `${path} (${res.status}): ${JSON.stringify(value)}`).toBe(true);
        return value as any;
      };

      try {
        const modelHandle = `durable-worker-${backend}-model`;
        const cardRes = await fetch(`${base}/v1/oma/model_cards`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "ant",
            model_id: modelHandle,
            api_key: "test",
            base_url: "http://unused.invalid",
          }),
        });
        expect([201, 409]).toContain(cardRes.status);

        const faux = fauxProvider({ tokensPerSecond: 100_000 });
        faux.setResponses([
          fauxAssistantMessage([
            fauxToolCall("read", { file_path: "/workspace/first.txt" }, { id: "db_read_1" }),
            fauxToolCall("read", { file_path: "/workspace/second.txt" }, { id: "db_read_2" }),
          ], { stopReason: "toolUse" }),
          fauxAssistantMessage([
            fauxToolCall("bash", { command: `echo verified-${backend}` }, { id: "db_bash_1" }),
          ], { stopReason: "toolUse" }),
          fauxAssistantMessage(`Completed full chain on ${backend}.`),
        ]);
        const models = createModels();
        models.setProvider(faux.provider);

        const harnessId = `durable-chain-${backend}-${crypto.randomUUID()}`;
        registerHarness(harnessId, () => ({
          async run(ctx: HarnessContext) {
            if (dispatcherSandboxErrors.length === 0) {
              try {
                await ctx.runtime.sandbox.exec("echo forbidden");
              } catch (err) {
                dispatcherSandboxErrors.push(err instanceof Error ? err.message : String(err));
              }
            }
            await new PiHarness().run({
              ...ctx,
              pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
            });
          },
        }));

        const agent = await request("/v1/agents", {
          name: `chain-${backend}`,
          model: modelHandle,
          system: "Execute tools.",
          _oma: { harness: harnessId },
          tools: [{ type: "agent_toolset_20260401" }],
        });
        const env = await request("/v1/environments", {
          name: `env-${backend}`,
          config: { type: "cloud" },
        });
        const session = await request("/v1/sessions", {
          agent: { type: "agent", id: agent.id, version: agent.version },
          environment_id: env.id,
        });

        await request(`/v1/sessions/${session.id}/events`, {
          events: [{ type: "user.message", content: [{ type: "text", text: "Run tools." }] }],
        });

        const history = async () =>
          (await request(`/v1/sessions/${session.id}/events?limit=1000&order=asc`)).data as any[];

        await expect.poll(
          async () => {
            const events = await history();
            const done = events.some(
              (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
            );
            if (!done) return false;
            const pendingRow = await getSql().prepare(
              "SELECT COUNT(*) AS n FROM managed_tool_requests WHERE session_id = ? AND state IN ('queued', 'claimed')",
            ).bind(session.id).first<{ n: number | string }>();
            return Number(pendingRow?.n ?? 0) === 0;
          },
          { timeout: 30_000 },
        ).toBe(true);

        expect(dispatcherSandboxErrors).toHaveLength(1);
        expect(dispatcherSandboxErrors[0]).toMatch(/Model dispatcher must not invoke SandboxPort/i);
        expect(peakReads).toBe(2);

        const events = await history();
        expect(events.filter((e) => e.type === "user.tool_result").map((e) => e.tool_use_id)).toEqual([
          "db_read_1",
          "db_read_2",
          "db_bash_1",
        ]);
        expect(events.filter((e) => e.type === "agent.tool_result").map((e) => e.tool_use_id)).toEqual([
          "db_read_1",
          "db_read_2",
          "db_bash_1",
        ]);
        expect(events.some((e) =>
          e.type === "agent.tool_result"
          && e.tool_use_id === "db_bash_1"
          && JSON.stringify(e.content).includes(`verified-${backend}`),
        )).toBe(true);
        expect(events.some((e) =>
          e.type === "agent.message"
          && JSON.stringify(e.content).includes(`Completed full chain on ${backend}.`),
        )).toBe(true);

        const rows = await getSql().prepare(
          "SELECT tool_use_id, state, result_json FROM managed_tool_requests WHERE session_id = ? ORDER BY created_at_ms ASC",
        ).bind(session.id).all<{ tool_use_id: string; state: string; result_json: string | null }>();
        expect(rows.results).toHaveLength(3);
        expect(rows.results.every((row) => row.state === "completed")).toBe(true);
        expect(rows.results.every((row) => Boolean(JSON.parse(row.result_json ?? "{}").publishedAt))).toBe(true);
      } finally {
        releaseFirstRead();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await cp.stop("test");
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  });
}
