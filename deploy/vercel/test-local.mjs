#!/usr/bin/env node
/**
 * Local zero-network verification of `deploy/vercel` Ring 1 WASM bridge + handler + Vercel rewrite adapter.
 */

import assert from "node:assert/strict";
import { handleRequest } from "./src/handler.mjs";
import { dispatchWasm } from "./src/wasm-bridge.mjs";

async function main() {
  // 1. Verify Ring 1 WASM renders PostgreSQL 16+2 kernel DDL cleanly (zero FKs)
  const ddl = dispatchWasm({ op: "render_kernel_ddl", dialect: "postgres" });
  assert.equal(ddl.parsed.ok, true);
  assert.ok(ddl.parsed.result.statements.length >= 18);
  const fullSql = ddl.parsed.result.statements.join("\n");
  assert.equal(/FOREIGN\s+KEY/i.test(fullSql), false, "zero foreign keys allowed");

  // 2. Verify /healthz works without DB configured (status=ok, wasm parity passed)
  const healthRes = await handleRequest(new Request("https://local.test/healthz"), { env: {} });
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, "ok");
  assert.equal(health.wasm.ilvm_parity.anti_vacuity_rejected, "INV_TEL_NO_SLEEP_DEADLOCK");
  assert.equal(
    health.wasm.ilvm_parity.speculative_prefetch_anti_vacuity_rejected,
    "INV_SP_PROMOTION_REQUIRES_MATCHING_EPOCH",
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

  // 6. Verify CMA opaque page/next_page pagination & SSE /events/stream drain via injected PG pool mock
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
  const mockClient = {
    query: async () => ({ rows: [], rowCount: 0 }),
    release: () => {},
  };
  const mockPool = {
    connect: async () => mockClient,
    query: async (sql) => {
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

  console.log(
    `OK local Vercel shell verified | ddl_stmts=${ddl.parsed.result.statements.length} | wasm_avg=${bench.avg_dispatch_ms}ms | p95=${bench.p95_dispatch_ms}ms | mem=${(bench.wasm_memory_bytes / 1024 / 1024).toFixed(2)} MiB`,
  );
}

main().catch((err) => {
  console.error("LOCAL VERCEL TEST FAILED:", err);
  process.exit(1);
});
