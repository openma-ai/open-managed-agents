#!/usr/bin/env node
/**
 * Black-box E2E & WASM Overhead Verification Suite for OpenMA v2 Cloudflare Workers.
 * Works identically against local `wrangler dev --local` (workerd) and live `*.workers.dev`.
 *
 * Usage:
 *   node deploy/cloudflare/test-live.mjs <base-url> [api-key]
 */

import assert from "node:assert/strict";

const BASE = (process.argv[2] || "http://127.0.0.1:8788").replace(/\/+$/, "");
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
  console.log(`\n==> [1/5] Healthz & Ring 1 WASM ILVM Parity (${BASE})`);
  const health = await req("GET", "/healthz", undefined, false);
  assert.equal(health.status, 200, `healthz failed: ${JSON.stringify(health.json)}`);
  assert.equal(health.json.status, "ok");
  assert.equal(health.json.wasm.ilvm_parity.anti_vacuity_rejected, "INV_TEL_NO_SLEEP_DEADLOCK");
  console.log(
    `  OK /healthz (${health.rttMs}ms RTT) | wasm_init=${health.json.wasm.wasm_init_ms}ms | mem=${(health.json.wasm.wasm_memory_bytes / 1024 / 1024).toFixed(2)} MiB | bindings=${JSON.stringify(health.json.bindings)}`,
  );

  console.log("\n==> [2/5] Live Edge WASM Overhead Benchmark (50x openma_dispatch)");
  const bench = await req("GET", "/internal/wasm-bench?iters=50", undefined, false);
  assert.equal(bench.status, 200);
  assert.equal(bench.json.ilvm_anti_vacuity_rejected, "INV_TEL_NO_SLEEP_DEADLOCK");
  console.log(
    `  OK wasm-bench (${bench.rttMs}ms RTT) | avg=${bench.json.avg_dispatch_ms}ms | p50=${bench.json.p50_dispatch_ms}ms | p95=${bench.json.p95_dispatch_ms}ms | max=${bench.json.max_dispatch_ms}ms | 50-call CPU=${bench.json.total_cpu_ms}ms | wasm_mem=${(bench.json.wasm_memory_bytes / 1024 / 1024).toFixed(2)} MiB`,
  );

  console.log("\n==> [3/5] Auth Guard & Adversarial Real D1 6-CAS Test (Rollbacks + Cold Hibernation)");
  const unauth = await req("GET", "/v1/agents", undefined, false);
  assert.equal(unauth.status, 401, "expected 401 without API key");
  const cas = await req("POST", "/internal/cas-test", {});
  assert.equal(cas.status, 200, `cas-test failed: ${JSON.stringify(cas.json)}`);
  assert.equal(cas.json.ok, true, `CAS invariant failure: ${JSON.stringify(cas.json)}`);
  console.log(
    `  OK D1 6-CAS (${cas.rttMs}ms RTT, worker=${cas.json.elapsed_ms}ms) | dedupe_rejected=${cas.json.duplicate_rejected} | stale_epoch_rolled_back=${cas.json.stale_epoch_rolled_back} | cold_park=${cas.json.parked_phase} (lease_released=${cas.json.lease_released_on_park}) -> woken=${cas.json.woken_phase}/${cas.json.woken_ready_kind}`,
  );

  console.log("\n==> [4/5] Full E2E: Agent -> Session -> D1 Append -> SessionDO Burst -> CF Queue -> WASM POMDP -> D1 Commit");
  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
  const agt = await req("POST", "/v1/agents", {
    agent_id: `agt_cf_${suffix}`,
    name: "Cloudflare Edge Agent",
    provider: "local-demo",
    model: "local-demo-v2",
  });
  assert.equal(agt.status, 201, `create agent failed: ${JSON.stringify(agt.json)}`);

  const sess = await req("POST", "/v1/sessions", {
    session_id: `sess_cf_${suffix}`,
    agent_id: agt.json.agent_id,
  });
  assert.equal(sess.status, 201, `create session failed: ${JSON.stringify(sess.json)}`);

  const append = await req("POST", `/v1/sessions/${sess.json.session_id}/events`, {
    thread_id: "main",
    events: [{ type: "user.message", payload: { text: "Verify live Cloudflare Workers + WASM + D1 + SessionDO + Queue!" } }],
  });
  assert.equal(append.status, 201, `append events failed: ${JSON.stringify(append.json)}`);
  assert.ok(append.json.do_burst, "missing SessionDO burst response");
  console.log(
    `  OK POST /events (${append.rttMs}ms RTT) | DO burst=${append.json.do_burst.do_burst_ms}ms | do_sqlite_bursts=${append.json.do_burst.do_sqlite_bursts} | queue_enqueued=${append.json.do_burst.queue_enqueued}`,
  );

  // Poll until CF Queue consumer executes WASM POMDP step and commits events 2..4 to D1
  let events = [];
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const list = await req("GET", `/v1/sessions/${sess.json.session_id}/events?thread_id=main&after_seq=0`);
    assert.equal(list.status, 200);
    events = list.json.data || [];
    if (events.some((e) => e.event_type === "session.status_idle")) break;
    await new Promise((r) => setTimeout(r, 350));
  }

  assert.equal(events.length, 4, `expected 4 committed events, got ${events.length}: ${JSON.stringify(events)}`);
  assert.deepEqual(
    events.map((e) => `${e.thread_seq}:${e.event_type}`),
    ["1:user.message", "2:session.status_running", "3:agent.message", "4:session.status_idle"],
  );
  // Assert zero physical pk leaked in API wire responses
  for (const ev of events) {
    assert.equal("pk" in ev, false, "physical pk must never leak to wire API");
  }
  const agentMsg = events.find((e) => e.event_type === "agent.message");
  console.log(
    `  OK Queue -> WASM -> D1 committed 4 contiguous events | agent.message wasm_dispatch=${agentMsg.payload.wasm_dispatch_ms}ms | text="${agentMsg.payload.content.text}"`,
  );

  console.log("\n==> [5/5] CMA Opaque Page/NextPage Cursor, SSE Drain & Thread Head / Lease Release");
  const page1 = await req("GET", `/v1/sessions/${sess.json.session_id}/events?limit=2`);
  assert.equal(page1.status, 200);
  assert.equal(page1.json.has_more, true);
  assert.ok(page1.json.next_page?.startsWith("oma_p1_"));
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
  assert.equal(page2.json.next_page, undefined);
  assert.deepEqual(
    page2.json.data.map((e) => e.thread_seq),
    [3, 4],
  );

  const sseRes = await fetch(
    `${BASE}/v1/sessions/${sess.json.session_id}/events/stream?page=${encodeURIComponent(page1.json.next_page)}`,
    { headers: { "x-api-key": API_KEY } },
  );
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.ok(sseText.includes("event: agent.message") && sseText.includes("event: session.status_idle"));

  const head = await req("GET", `/v1/sessions/${sess.json.session_id}/threads/main`);
  assert.equal(head.status, 200);
  assert.equal(Number(head.json.applied_seq), 4);
  assert.equal(Number(head.json.settled_seq), 4);
  assert.equal(head.json.phase, "idle");
  assert.equal(head.json.ready_kind, "none");
  assert.equal(Number(head.json.lease.epoch), 1);
  assert.equal(head.json.lease.owner_id, null);
  console.log(
    `  OK CMA page=[1,2]->next_page->[3,4] | SSE drain ok | head applied=4 settled=4 phase=idle | lease epoch=1 released (owner_id=null)\n`,
  );
  console.log("ALL CLOUDFLARE WORKERS LIVE E2E TESTS PASSED!");
}

main().catch((err) => {
  console.error("\nCLOUDFLARE E2E TEST FAILED:", err);
  process.exit(1);
});
