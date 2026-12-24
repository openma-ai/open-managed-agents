#!/usr/bin/env node
/**
 * Black-box E2E & WASM Overhead Verification Suite for OpenMA v2 on Vercel Serverless.
 * Works identically against local `vercel dev` and live `https://*.vercel.app`.
 *
 * Usage:
 *   node deploy/vercel/test-live.mjs <base-url> [api-key]
 */

import assert from "node:assert/strict";

const BASE = (process.argv[2] || "http://127.0.0.1:3000").replace(/\/+$/, "");
const API_KEY = process.argv[3] || process.env.OPENMA_API_KEY || "oma_dev_local";

async function req(method, path, body, auth = true) {
  const t0 = performance.now();
  const headers = {};
  if (auth) headers["x-api-key"] = API_KEY;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, rttMs: Number((performance.now() - t0).toFixed(1)) };
}

async function main() {
  console.log(`\n==> [0/5] Console Web SPA Static Hosting Check (${BASE}/)`);
  const spaRes = await fetch(`${BASE}/`);
  const spaHtml = await spaRes.text();
  assert.equal(spaRes.status, 200, `Console SPA root failed: HTTP ${spaRes.status}`);
  assert.ok(spaHtml.includes('id="root"'), "Console SPA HTML missing #root mount");
  console.log(`  OK GET / (HTTP 200, ${spaHtml.length} bytes HTML, #root present)`);

  console.log(`\n==> [1/5] Healthz, Ring 1 WASM ILVM Parity & Vercel Postgres Probe (${BASE})`);
  const health = await req("GET", "/healthz", undefined, false);
  assert.equal(health.status, 200, `healthz failed: ${JSON.stringify(health.json)}`);
  assert.equal(health.json.status, "ok", `unhealthy status: ${JSON.stringify(health.json)}`);
  assert.equal(health.json.wasm.ilvm_parity.anti_vacuity_rejected, "INV_TEL_NO_SLEEP_DEADLOCK");
  assert.equal(
    health.json.wasm.ilvm_parity.speculative_prefetch_anti_vacuity_rejected,
    "INV_SP_PROMOTION_REQUIRES_MATCHING_EPOCH",
  );
  assert.equal(health.json.database.connected, true, `DB not connected: ${JSON.stringify(health.json.database)}`);
  console.log(
    `  OK /healthz (${health.rttMs}ms RTT) | region=${health.json.vercel_region} | db=${health.json.database.env_key} (${health.json.database.tables} tables, ${health.json.database.ping_ms}ms) | wasm_init=${health.json.wasm.wasm_init_ms}ms | mem=${(health.json.wasm.wasm_memory_bytes / 1024 / 1024).toFixed(2)} MiB`,
  );

  console.log("\n==> [2/5] Live Vercel Serverless WASM Overhead Benchmark (50x openma_dispatch)");
  const bench = await req("GET", "/internal/wasm-bench?iters=50", undefined, false);
  assert.equal(bench.status, 200);
  assert.equal(bench.json.ilvm_anti_vacuity_rejected, "INV_TEL_NO_SLEEP_DEADLOCK");
  console.log(
    `  OK wasm-bench (${bench.rttMs}ms RTT) | avg=${bench.json.avg_dispatch_ms}ms | p50=${bench.json.p50_dispatch_ms}ms | p95=${bench.json.p95_dispatch_ms}ms | max=${bench.json.max_dispatch_ms}ms | 50-call CPU=${bench.json.total_cpu_ms}ms | wasm_mem=${(bench.json.wasm_memory_bytes / 1024 / 1024).toFixed(2)} MiB`,
  );

  console.log("\n==> [3/5] Auth Guard & Adversarial Real Postgres 6-CAS + Compaction CAS Test");
  const unauth = await req("GET", "/v1/agents", undefined, false);
  assert.equal(unauth.status, 401, "expected 401 without API key");
  const cas = await req("POST", "/internal/cas-test", {});
  assert.equal(cas.status, 200, `cas-test failed: ${JSON.stringify(cas.json)}`);
  assert.equal(cas.json.ok, true, `CAS invariant failure: ${JSON.stringify(cas.json)}`);
  console.log(
    `  OK PG 6-CAS + Compaction (${cas.rttMs}ms RTT, fn=${cas.json.elapsed_ms}ms) | dedupe_rejected=${cas.json.duplicate_rejected} | stale_epoch_rolled_back=${cas.json.stale_epoch_rolled_back} | cold_park=${cas.json.parked_phase} (lease_released=${cas.json.lease_released_on_park}) -> woken=${cas.json.woken_phase}/${cas.json.woken_ready_kind} | compacted_base_seq=${cas.json.compacted_base_seq} (stale_draft_rejected=${cas.json.stale_compaction_rejected})`,
  );

  console.log("\n==> [4/5] Full E2E: Agent -> Session -> PG Append -> waitUntil WASM Controller -> PG Commit + Usage");
  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
  const agt = await req("POST", "/v1/agents", {
    agent_id: `agt_vc_${suffix}`,
    name: "Vercel Serverless Agent",
    provider: "local-demo",
    model: "local-demo-v2",
  });
  assert.equal(agt.status, 201, `create agent failed: ${JSON.stringify(agt.json)}`);

  const sess = await req("POST", "/v1/sessions", {
    session_id: `sess_vc_${suffix}`,
    agent_id: agt.json.agent_id,
  });
  assert.equal(sess.status, 201, `create session failed: ${JSON.stringify(sess.json)}`);

  const append = await req("POST", `/v1/sessions/${sess.json.session_id}/events`, {
    thread_id: "main",
    events: [{ type: "user.message", payload: { text: "Verify live Vercel Serverless + openma_wasm.wasm + Vercel Postgres 6-CAS!" } }],
  });
  assert.equal(append.status, 201, `append events failed: ${JSON.stringify(append.json)}`);
  console.log(
    `  OK POST /events (${append.rttMs}ms RTT) | dispatch_mode=${append.json.dispatch_mode}`,
  );

  let events = [];
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const list = await req("GET", `/v1/sessions/${sess.json.session_id}/events?thread_id=main&after_seq=0`);
    assert.equal(list.status, 200);
    events = list.json.data || [];
    if (events.some((e) => e.event_type === "session.status_idle")) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  assert.equal(events.length, 4, `expected 4 committed events, got ${events.length}: ${JSON.stringify(events)}`);
  assert.deepEqual(
    events.map((e) => `${e.thread_seq}:${e.event_type}`),
    ["1:user.message", "2:session.status_running", "3:agent.message", "4:session.status_idle"],
  );
  for (const ev of events) {
    assert.equal("pk" in ev, false, "physical pk must never leak to wire API");
  }
  const agentMsg = events.find((e) => e.event_type === "agent.message");
  console.log(
    `  OK WASM Controller -> Postgres committed 4 contiguous events | wasm_dispatch=${agentMsg.payload.wasm_dispatch_ms}ms | text="${agentMsg.payload.content.text}"`,
  );

  console.log("\n==> [5/5] CMA Opaque Page/NextPage Cursor, SSE Stream Drain, Thread Head / Lease Release, Cron Tick & Usage");
  const page1 = await req("GET", `/v1/sessions/${sess.json.session_id}/events?limit=2`);
  assert.equal(page1.status, 200);
  assert.equal(page1.json.has_more, true);
  assert.ok(page1.json.next_page?.startsWith("oma_p1_"), `missing opaque next_page: ${JSON.stringify(page1.json)}`);
  assert.deepEqual(
    page1.json.data.map((e) => e.thread_seq),
    [1, 2],
  );

  const page2 = await req(
    "GET",
    `/v1/sessions/${sess.json.session_id}/events?limit=2&page=${encodeURIComponent(page1.json.next_page)}`,
  );
  assert.equal(page2.status, 200);
  assert.equal(page2.json.has_more, false);
  assert.equal(page2.json.next_page, undefined, "terminal page must omit next_page for CMA paginators");
  assert.deepEqual(
    page2.json.data.map((e) => e.thread_seq),
    [3, 4],
  );

  const sseRes = await fetch(
    `${BASE}/v1/sessions/${sess.json.session_id}/events/stream?page=${encodeURIComponent(page1.json.next_page)}`,
    { headers: { "x-api-key": API_KEY } },
  );
  assert.equal(sseRes.status, 200);
  assert.ok(sseRes.headers.get("content-type")?.includes("text/event-stream"));
  const sseText = await sseRes.text();
  assert.ok(sseText.includes("event: agent.message") && sseText.includes("event: session.status_idle"));

  let head = null;
  const settleDeadline = Date.now() + 10_000;
  while (Date.now() < settleDeadline) {
    head = await req("GET", `/v1/sessions/${sess.json.session_id}/threads/main`);
    assert.equal(head.status, 200);
    if (Number(head.json.settled_seq) === 4 && head.json.lease?.owner_id === null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(Number(head.json.applied_seq), 4);
  assert.equal(Number(head.json.settled_seq), 4);
  assert.equal(head.json.phase, "idle");
  assert.equal(head.json.ready_kind, "none");
  assert.equal(Number(head.json.lease.epoch), 1);
  assert.equal(head.json.lease.owner_id, null);

  const usage = await req("GET", `/v1/usage?session_id=${encodeURIComponent(sess.json.session_id)}`);
  assert.equal(usage.status, 200);
  assert.equal(usage.json.data.length, 1);

  const cron = await req("POST", "/internal/vercel/cron-tick", {});
  assert.equal(cron.status, 200);
  assert.equal(cron.json.ok, true);

  console.log(
    `  OK CMA page=[1,2]->next_page->[3,4] (has_more=false) | SSE drain ok | head applied=4 settled=4 phase=idle | lease epoch=1 released | usage_events=1 | cron_tick ok\n`,
  );
  console.log("ALL VERCEL SERVERLESS LIVE E2E TESTS PASSED!");
}

main().catch((err) => {
  console.error("\nVERCEL E2E TEST FAILED:", err);
  process.exit(1);
});
