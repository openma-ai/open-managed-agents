import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  type LiveEventRecord,
  makeApiKeyAuthPluginLayer,
  makeHttpSessionTransportLayer,
  makeSessionStreamEngine,
} from "../src/index.ts";

describe("Console v2 Engine real HTTP Transport (openma-host contract)", () => {
  let server: Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("connects, posts events with AuthPlugin headers, handles 503 Ambiguous fail-closed, and reconciles via snapshot", async () => {
    let postAttempt = 0;
    const receivedOnClient: LiveEventRecord[] = [];
    const seenKeys: string[] = [];

    server = createServer((req, res) => {
      seenKeys.push(String(req.headers["x-api-key"] ?? ""));
      if (req.method === "GET" && req.url?.startsWith("/v1/sessions/sess_live/events")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                workspace_id: "ws_1",
                session_id: "sess_live",
                thread_id: "main",
                thread_seq: 1,
                event_id: "sevt_1",
                event_type: "user.message",
                payload: { text: "synced" },
                created_at_ms: 1000,
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/sessions/sess_live/events") {
        postAttempt += 1;
        if (postAttempt === 1) {
          // Simulate ambiguous 503 gateway timeout on first submit
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "gateway_timeout" } }));
          return;
        }
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            events: [
              {
                workspace_id: "ws_1",
                session_id: "sess_live",
                thread_id: "main",
                thread_seq: 2,
                event_id: "sevt_2",
                event_type: "user.message",
                payload: { text: "after reconcile" },
                created_at_ms: 2000,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const layer = Layer.mergeAll(
      makeApiKeyAuthPluginLayer({ apiKey: "oma_http_test", workspaceId: "ws_1" }),
      makeHttpSessionTransportLayer({
        baseUrl: `http://127.0.0.1:${port}`,
        sessionId: "sess_live",
        onEventsReceived: (evs) => receivedOnClient.push(...evs),
      }),
    );

    const finalSnap = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* makeSessionStreamEngine("sess_live");
        yield* engine.authenticateFromPlugin;
        yield* engine.connect;

        // First POST hits 503 -> ILVM transitions fail-closed to UnknownOutcome
        const amb = yield* engine.submitMessage;
        expect(amb.machine.state.submit).toBe("UnknownOutcome");

        // Reconcile against GET /v1/sessions/sess_live/events restores Idle
        const synced = yield* engine.reconcileAmbiguousSubmit;
        expect(synced.machine.state.submit).toBe("Idle");

        // Second POST succeeds 201
        return yield* engine.submitMessage;
      }).pipe(Effect.provide(layer)),
    );

    expect(finalSnap.machine.state.submit).toBe("Idle");
    expect(seenKeys.every((k) => k === "oma_http_test")).toBe(true);
    expect(receivedOnClient.some((e) => e.event_id === "sevt_2")).toBe(true);
  });
});
