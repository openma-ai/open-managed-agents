#!/usr/bin/env node
/**
 * Local zero-network verification of `deploy/vercel` Ring 1 WASM bridge + handler + Vercel rewrite adapter.
 */

import assert from "node:assert/strict";
import { handleControllerRequest } from "./src/controller.mjs";
import { handleRequest } from "./src/handler.mjs";
import { createHttpPort, executeWasmHttpCall } from "./src/http-port.mjs";
import {
  createHttpRpcWakeupPort,
  createInProcessWakeupPort,
  createNoopWakeupPort,
} from "./src/wakeup-port.mjs";
import { dispatchWasm } from "./src/wasm-bridge.mjs";

async function main() {
  // 1. Verify Ring 1 WASM renders PostgreSQL 16+2 kernel DDL cleanly (zero FKs)
  const ddl = dispatchWasm({ op: "render_kernel_ddl", dialect: "postgres" });
  assert.equal(ddl.parsed.ok, true);
  assert.ok(ddl.parsed.result.statements.length >= 18);
  const fullSql = ddl.parsed.result.statements.join("\n");
  assert.equal(/FOREIGN\s+KEY/i.test(fullSql), false, "zero foreign keys allowed");
  assert.ok(fullSql.includes("archived_seq"), "session_threads DDL must include archived_seq");
  assert.ok(fullSql.includes("archive_manifest_key"), "session_threads DDL must include archive_manifest_key");

  // 2. Verify /healthz works without DB configured (status=ok, wasm parity passed)
  const healthRes = await handleRequest(new Request("https://local.test/healthz"), { env: {} });
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, "ok");
  assert.equal(health.role, "api");
  assert.deepEqual(health.split_roles, ["api", "controller"]);
  assert.equal(health.wakeup_mode, "in-process");
  assert.equal(health.wasm.ilvm_parity.anti_vacuity_rejected, "INV_TEL_NO_SLEEP_DEADLOCK");
  assert.equal(
    health.wasm.ilvm_parity.speculative_prefetch_anti_vacuity_rejected,
    "INV_SP_PROMOTION_REQUIRES_MATCHING_EPOCH",
  );
  assert.equal(
    health.wasm.ilvm_parity.model_stream_anti_vacuity_rejected,
    "INV_MSP_NO_TRUNCATED_TOOL_DISPATCH",
  );
  assert.equal(
    health.wasm.ilvm_parity.event_log_tiering_anti_vacuity_rejected,
    "INV_ELT_NEVER_DELETE_UNARCHIVED",
  );

  // 3. Verify /internal/wasm-bench runs 20 iterations locally with sub-ms dispatch
  const benchRes = await handleRequest(new Request("https://local.test/internal/wasm-bench?iters=20"), {
    env: {},
  });
  assert.equal(benchRes.status, 200);
  const bench = await benchRes.json();
  assert.equal(bench.iters, 20);
  assert.equal(bench.ilvm_anti_vacuity_rejected, "INV_TEL_NO_SLEEP_DEADLOCK");

  // 4. Verify CMA opaque page cursor encode/decode through Ring 1 WASM
  const enc = dispatchWasm({
    op: "encode_opaque_page",
    watermarks: { threads: { main: 4, sub_1: 2 } },
  });
  assert.equal(enc.parsed.ok, true);
  assert.ok(enc.parsed.result.page.startsWith("oma_p1_"));
  const dec = dispatchWasm({
    op: "decode_opaque_page",
    page: enc.parsed.result.page,
  });
  assert.equal(dec.parsed.ok, true);
  assert.equal(dec.parsed.result.threads.main, 4);
  assert.equal(dec.parsed.result.threads.sub_1, 2);

  // 5. Verify 503 when calling DB-backed routes without a Postgres URL
  const noDbRes = await handleRequest(
    new Request("https://local.test/v1/agents", { headers: { "x-api-key": "oma_dev_local" } }),
    { env: {} },
  );
  assert.equal(noDbRes.status, 503);

  // 6. Verify head-table-driven O(K*limit) CMA pagination & SSE /events/stream drain via injected PG pool mock
  const sampleRows = [
    {
      workspace_id: "default",
      session_id: "sess_mock",
      thread_id: "main",
      thread_seq: 1,
      event_id: "ev_1",
      event_type: "user.message",
      dedupe_key: null,
      payload_json: JSON.stringify({ text: "hello" }),
      created_at_ms: 1000,
    },
    {
      workspace_id: "default",
      session_id: "sess_mock",
      thread_id: "main",
      thread_seq: 2,
      event_id: "ev_2",
      event_type: "agent.message",
      dedupe_key: null,
      payload_json: JSON.stringify({ text: "world" }),
      created_at_ms: 1001,
    },
    {
      workspace_id: "default",
      session_id: "sess_mock",
      thread_id: "sub_1",
      thread_seq: 1,
      event_id: "ev_3",
      event_type: "session.status_idle",
      dedupe_key: null,
      payload_json: JSON.stringify({}),
      created_at_ms: 1002,
    },
  ];
  const queriedThreads = [];
  const mockClient = {
    query: async () => ({ rows: [], rowCount: 0 }),
    release: () => {},
  };
  const mockPool = {
    connect: async () => mockClient,
    query: async (sql, params = []) => {
      if (sql.includes("FROM session_threads") && sql.includes("ORDER BY thread_id")) {
        return {
          rows: [
            { thread_id: "main", applied_seq: 2, base_seq: 0 },
            { thread_id: "sub_1", applied_seq: 1, base_seq: 0 },
          ],
          rowCount: 2,
        };
      }
      if (sql.includes("FROM session_events") && sql.includes("AND thread_id = $3")) {
        const tid = params[2];
        const afterSeq = Number(params[3] ?? 0);
        const cap = Number(params[4] ?? 1000);
        queriedThreads.push(`${tid}>${afterSeq}`);
        const filtered = sampleRows
          .filter((r) => r.thread_id === tid && r.thread_seq > afterSeq)
          .slice(0, cap);
        return { rows: filtered, rowCount: filtered.length };
      }
      if (sql.includes("FROM session_events")) {
        return { rows: sampleRows, rowCount: sampleRows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const authHeaders = { "x-api-key": "oma_dev_local" };
  const p1Res = await handleRequest(
    new Request("https://local.test/v1/sessions/sess_mock/events?limit=2", { headers: authHeaders }),
    { env: {}, pool: mockPool },
  );
  assert.equal(p1Res.status, 200);
  const p1 = await p1Res.json();
  assert.equal(p1.has_more, true);
  assert.equal(p1.data.length, 2);
  assert.ok(p1.next_page?.startsWith("oma_p1_"));

  queriedThreads.length = 0;
  const p2Res = await handleRequest(
    new Request(
      `https://local.test/v1/sessions/sess_mock/events?limit=2&page=${encodeURIComponent(p1.next_page)}`,
      { headers: authHeaders },
    ),
    { env: {}, pool: mockPool },
  );
  assert.equal(p2Res.status, 200);
  const p2 = await p2Res.json();
  assert.equal(p2.has_more, false);
  assert.equal(p2.next_page, undefined);
  assert.deepEqual(
    p2.data.map((e) => e.event_id),
    ["ev_3"],
  );
  // Proves head-table routing skipped quiescent thread `main` (applied_seq=2 <= after_seq=2) with 0 queries!
  assert.deepEqual(queriedThreads, ["sub_1>0"]);

  const sseRes = await handleRequest(
    new Request(
      `https://local.test/v1/sessions/sess_mock/events/stream?page=${encodeURIComponent(p1.next_page)}`,
      { headers: authHeaders },
    ),
    { env: {}, pool: mockPool },
  );
  assert.equal(sseRes.status, 200);
  assert.ok(sseRes.headers.get("content-type")?.includes("text/event-stream"));
  const sseBody = await sseRes.text();
  assert.ok(sseBody.includes("id: ev_3") && sseBody.includes("event: session.status_idle"));

  // 7. Verify generic Ring 3 Host HttpPort (`http-port.mjs`) + Ring 1 openma_wasm.wasm:
  //    (a) Anthropic SSE streaming text + Prompt Cache markers + picodollar metering
  const belief = {
    thread_id: "main",
    history_watermark: 1,
    active_options: [],
    ambiguous_unreconciled: false,
    projected_context: {
      last_user_prompt: "Summarize README",
      events: [{ type: "user.message", payload: { text: "Summarize README" } }],
    },
    remaining_budget: {
      max_steps: 8,
      spent_steps: 0,
      max_cost_picodollars: 1_000_000_000,
      spent_cost_picodollars: 0,
    },
  };
  let capturedAntReq = null;
  const antTurn = await executeWasmHttpCall({
    dispatchWasm,
    buildRequest: {
      op: "build_llm_request",
      config: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        api_key: "sk-ant-test",
        stream: true,
        max_tokens: 512,
      },
      belief,
    },
    parseRequest: ({ contentType, body }) => ({
      op: "parse_llm_response",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      step_index: 0,
      belief,
      content_type: contentType,
      body,
    }),
    fetchImpl: async (url, init) => {
      capturedAntReq = { url, headers: init.headers, body: JSON.parse(init.body) };
      const body = [
        `data: {"type":"message_start","message":{"usage":{"input_tokens":500,"cache_read_input_tokens":400}}}`,
        `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Verified via WASM!"}}`,
        `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":32}}`,
      ].join("\n");
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  assert.equal(capturedAntReq.url, "https://api.anthropic.com/v1/messages");
  assert.equal(capturedAntReq.headers["x-api-key"], "sk-ant-test");
  assert.equal(capturedAntReq.body.system[0].cache_control.type, "ephemeral");
  assert.equal(antTurn.proposal.Terminate.output.text, "Verified via WASM!");
  assert.equal(antTurn.cache_read_input_tokens, 400);
  assert.ok(antTurn.cost_picodollars > 0);

  //    (b) OpenAI 429 transient retry -> succeeds on attempt 2 with tool_call
  let oaiAttempts = 0;
  const oaiTurn = await executeWasmHttpCall({
    dispatchWasm,
    buildRequest: {
      op: "build_llm_request",
      config: {
        provider: "openai",
        model: "gpt-4.1",
        api_key: "sk-oai-test",
        stream: false,
        max_tokens: 512,
      },
      belief,
    },
    parseRequest: ({ contentType, body }) => ({
      op: "parse_llm_response",
      provider: "openai",
      model: "gpt-4.1",
      step_index: 0,
      belief,
      content_type: contentType,
      body,
    }),
    fetchImpl: async () => {
      oaiAttempts += 1;
      if (oaiAttempts === 1) {
        return new Response('{"error":"rate_limited"}', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  {
                    id: "call_read_1",
                    function: { name: "read_file", arguments: '{"path":"README.md"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 25 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(oaiAttempts, 2);
  assert.equal(oaiTurn.http_attempts, 2);
  assert.equal(oaiTurn.proposal.InvokeAction.kind, "read_file");
  assert.equal(oaiTurn.proposal.InvokeAction.params.path, "README.md");

  //    (c) INV-S13 anti-vacuity: truncated finish_reason=length with partial tool call MUST reject
  await assert.rejects(
    () =>
      executeWasmHttpCall({
        dispatchWasm,
        buildRequest: {
          op: "build_llm_request",
          config: {
            provider: "openai",
            model: "gpt-4.1",
            api_key: "sk-oai-test",
            stream: false,
            max_tokens: 512,
          },
          belief,
        },
        parseRequest: ({ contentType, body }) => ({
          op: "parse_llm_response",
          provider: "openai",
          model: "gpt-4.1",
          step_index: 0,
          belief,
          content_type: contentType,
          body,
        }),
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "length",
                  message: {
                    tool_calls: [
                      {
                        id: "call_trunc",
                        function: { name: "write_file", arguments: '{"path":"a.rs"' },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      }),
    /INV-S13/,
  );

  //    (d) Verify HttpPort maxInFlight concurrency semaphore + per-attempt timeout guardrail
  let active = 0;
  let peak = 0;
  const boundedPort = createHttpPort({ maxInFlight: 2, defaultTimeoutMs: 50, maxAttempts: 1 });
  await Promise.all(
    [1, 2, 3, 4].map((i) =>
      boundedPort.executeHttpRequest(
        { url: `https://pool.test/${i}`, method: "GET" },
        {
          fetchImpl: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((r) => setTimeout(r, 15));
            active -= 1;
            return new Response('{"ok":true}', { status: 200 });
          },
        },
      ),
    ),
  );
  assert.equal(peak, 2, "HttpPort semaphore must cap peak concurrency at maxInFlight=2");

  await assert.rejects(
    () =>
      boundedPort.executeHttpRequest(
        { url: "https://timeout.test/hang", method: "GET" },
        {
          fetchImpl: (_url, init) =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener("abort", () =>
                reject(init.signal.reason || new Error("aborted")),
              );
            }),
        },
      ),
    /timeout|abort/i,
  );

  //    (e) Verify Ring 3 WakeupPort abstraction: InProcess vs HttpRpc (-> isolated api/controller) vs Noop
  let inProcTarget = null;
  const inProcPort = createInProcessWakeupPort({
    runStep: async (target) => {
      inProcTarget = target;
      return { ok: true, steps_executed: 1 };
    },
  });
  const inProcReceipt = await inProcPort.wake(
    { workspace_id: "default", session_id: "sess_w1", thread_id: "main", reason: "test" },
    { sync: true },
  );
  assert.equal(inProcReceipt.mode, "in_process_inline");
  assert.equal(inProcTarget.session_id, "sess_w1");

  const rpcPort = createHttpRpcWakeupPort({
    controllerUrl: "https://local.test/internal/controller/step",
    httpPort: createHttpPort({ maxAttempts: 1 }),
    authHeaders: { "x-openma-internal-secret": "sec_test" },
    fetchImpl: async (url, init) => {
      // Route directly into the isolated Controller Plane handler (`handleControllerRequest`)!
      return handleControllerRequest(
        new Request(url, { method: init.method, headers: init.headers, body: init.body }),
        { env: { OPENMA_INTERNAL_SECRET: "sec_test" }, pool: mockPool },
      );
    },
  });
  const rpcReceipt = await rpcPort.wake(
    { workspace_id: "default", session_id: "sess_rpc", thread_id: "main", reason: "test_rpc" },
    { sync: true },
  );
  assert.equal(rpcReceipt.mode, "http_rpc_inline");
  assert.equal(rpcReceipt.status, 200);
  assert.equal(rpcReceipt.result.skipped, "missing_thread");

  const noopReceipt = await createNoopWakeupPort().wake({ session_id: "sess_noop" });
  assert.equal(noopReceipt.mode, "noop_polling");

  // Unauthorized request to isolated Controller Plane MUST return 401
  const unauthCtrl = await handleControllerRequest(
    new Request("https://local.test/api/controller", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess_unauth" }),
    }),
    { env: { OPENMA_INTERNAL_SECRET: "sec_test" }, pool: mockPool },
  );
  assert.equal(unauthCtrl.status, 401);

  console.log(
    `OK local Vercel shell verified | ddl_stmts=${ddl.parsed.result.statements.length} | wasm_avg=${bench.avg_dispatch_ms}ms | p95=${bench.p95_dispatch_ms}ms | mem=${(bench.wasm_memory_bytes / 1024 / 1024).toFixed(2)} MiB | llm_codec_ms=${antTurn.wasm_codec_ms}ms | http_port_peak=${peak}`,
  );
}

main().catch((err) => {
  console.error("LOCAL VERCEL TEST FAILED:", err);
  process.exit(1);
});
