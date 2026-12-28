import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  type LiveEventRecord,
  SessionTransport,
  initialState,
  makeApiKeyAuthPluginLayer,
  makeHttpSessionTransportLayer,
  makeSessionStreamEngine,
} from "../src/index.ts";

describe("Console v2 Engine real CMA HTTP + SSE Transport (openma-host & serverless parity)", () => {
  let server: Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("drains /events/stream SSE backlog, posts with AuthPlugin headers, handles 503 Ambiguous fail-closed, and reconciles via CMA page/next_page", async () => {
    let postAttempt = 0;
    const receivedOnClient: LiveEventRecord[] = [];
    const seenKeys: string[] = [];
    const seenCursors: string[] = [];
    const seenPaths: string[] = [];

    server = createServer((req, res) => {
      seenKeys.push(String(req.headers["x-api-key"] ?? ""));
      seenPaths.push(`${req.method} ${req.url}`);

      if (req.method === "GET" && req.url?.startsWith("/v1/sessions/sess_live/events/stream")) {
        const ev1: LiveEventRecord = {
          workspace_id: "ws_1",
          session_id: "sess_live",
          thread_id: "main",
          thread_seq: 1,
          event_id: "sevt_1",
          event_type: "user.message",
          payload: { text: "sse drained" },
          created_at_ms: 1000,
        };
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.end(`id: ${ev1.event_id}\nevent: ${ev1.event_type}\ndata: ${JSON.stringify(ev1)}\n\n`);
        return;
      }

      if (req.method === "GET" && req.url?.startsWith("/v1/sessions/sess_live/events")) {
        const url = new URL(req.url, "http://127.0.0.1");
        const page = url.searchParams.get("page");
        res.writeHead(200, { "content-type": "application/json" });
        if (!page) {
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
                  payload: { text: "page 1" },
                  created_at_ms: 1000,
                },
              ],
              has_more: true,
              next_page: "oma_p1_page1",
              cursor: "oma_p1_page1",
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              data: [
                {
                  workspace_id: "ws_1",
                  session_id: "sess_live",
                  thread_id: "main",
                  thread_seq: 2,
                  event_id: "sevt_2_reconciled",
                  event_type: "agent.message",
                  payload: { text: "page 2 via opaque next_page" },
                  created_at_ms: 1500,
                },
              ],
              has_more: false,
              cursor: "oma_p1_page2",
            }),
          );
        }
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
                thread_seq: 3,
                event_id: "sevt_3",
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
        onCursorChanged: (c) => seenCursors.push(c),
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

        // Reconcile walks CMA page -> next_page -> has_more=false and restores Idle
        const synced = yield* engine.reconcileAmbiguousSubmit;
        expect(synced.machine.state.submit).toBe("Idle");

        // Second POST succeeds 201
        return yield* engine.submitMessage;
      }).pipe(Effect.provide(layer)),
    );

    expect(finalSnap.machine.state.submit).toBe("Idle");
    expect(seenKeys.every((k) => k === "oma_http_test")).toBe(true);
    expect(seenPaths.some((p) => p.startsWith("GET /v1/sessions/sess_live/events/stream"))).toBe(true);
    expect(seenPaths.some((p) => p.includes("page=oma_p1_page1"))).toBe(true);
    expect(seenCursors).toEqual(["oma_p1_page1", "oma_p1_page2"]);
    expect(receivedOnClient.some((e) => e.event_id === "sevt_1")).toBe(true);
    expect(receivedOnClient.some((e) => e.event_id === "sevt_2_reconciled")).toBe(true);
    expect(receivedOnClient.some((e) => e.event_id === "sevt_3")).toBe(true);
  });

  it("rejects OpenSseStream fail-closed when AbortSignal fires mid-flight", async () => {
    const ac = new AbortController();
    const fakeFetcher: typeof fetch = async () => {
      ac.abort();
      return new Response(JSON.stringify({ data: [], cursor: "c1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const layer = Layer.mergeAll(
      makeApiKeyAuthPluginLayer({ apiKey: "oma_abort_test", workspaceId: "ws_1" }),
      makeHttpSessionTransportLayer({
        baseUrl: "http://127.0.0.1:9",
        sessionId: "sess_abort",
        fetchImpl: fakeFetcher,
      }),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const transport = yield* SessionTransport;
        return yield* transport.execute(
          { kind: "OpenSseStream" },
          initialState(),
          { "x-api-key": "oma_abort_test" },
          ac.signal,
        );
      }).pipe(Effect.provide(layer)),
    );

    expect(outcome).toEqual({ kind: "Rejected" });
  });
});
