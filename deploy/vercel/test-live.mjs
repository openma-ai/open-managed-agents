#!/usr/bin/env node
/**
 * Black-box E2E & WASM Overhead Verification Suite for OpenMA v2 on Vercel Serverless.
 * Works identically against local `vercel dev` and live `https://*.vercel.app`.
 *
 * Usage:
 *   node deploy/vercel/test-live.mjs <base-url> [api-key] [--llm-model MiniMax-M4] [--llm-provider anthropic]
 */

import assert from "node:assert/strict";

const rawArgs = process.argv.slice(2);
const positional = [];
let llmModel = null;
let llmProvider = "anthropic";
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === "--llm-model" && rawArgs[i + 1]) {
    llmModel = rawArgs[i + 1];
    i += 1;
  } else if (rawArgs[i] === "--llm-provider" && rawArgs[i + 1]) {
    llmProvider = rawArgs[i + 1];
    i += 1;
  } else {
    positional.push(rawArgs[i]);
  }
}

const BASE = (positional[0] || "http://127.0.0.1:3000").replace(/\/+$/, "");
const API_KEY = positional[1] || process.env.OPENMA_API_KEY || "oma_dev_local";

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

  if (llmModel) {
    console.log(
      `==> [6/6] Live LLM (${llmProvider}/${llmModel}) Multi-Turn Tool Call + Cold Hibernation + Compaction${health.json.blob_backend && health.json.blob_backend !== "none" ? ` + Cold Offload (${health.json.blob_backend})` : ""}`,
    );
    const lSuffix = `llm_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    const lAgt = await req("POST", "/v1/agents", {
      agent_id: `agt_vc_${lSuffix}`,
      name: `Live Vercel ${llmModel} Agent`,
      provider: llmProvider,
      model: llmModel,
      spec: {
        system_prompt:
          "You are a concise verification assistant. When asked to inspect a file, ALWAYS call the `read_file` tool first before answering. Answer briefly in plain text.",
        max_tokens: 512,
      },
    });
    assert.equal(lAgt.status, 201, `create llm agent failed: ${JSON.stringify(lAgt.json)}`);

    const lSess = await req("POST", "/v1/sessions", {
      session_id: `sess_vc_${lSuffix}`,
      agent_id: lAgt.json.agent_id,
      config: { shield_level: "Standard", max_steps: 8 },
    });
    assert.equal(lSess.status, 201, `create llm session failed: ${JSON.stringify(lSess.json)}`);
    const sid = lSess.json.session_id;

    const turn1 = await req("POST", `/v1/sessions/${sid}/events`, {
      thread_id: "main",
      events: [
        {
          type: "user.message",
          payload: {
            text: "Use the `read_file` tool to read `Cargo.toml` and tell me the workspace codename.",
          },
        },
      ],
    });
    assert.equal(turn1.status, 201, `turn1 append failed: ${JSON.stringify(turn1.json)}`);

    let t1Events = [];
    let t1Head = null;
    const t1Deadline = Date.now() + 45_000;
    while (Date.now() < t1Deadline) {
      const h = await req("GET", `/v1/sessions/${sid}/threads/main`);
      t1Head = h.json;
      if (t1Head.phase === "requires_action" || (Number(t1Head.applied_seq) >= 3 && t1Head.phase === "idle" && t1Head.ready_kind === "none")) {
        const list = await req("GET", `/v1/sessions/${sid}/events?thread_id=main&after_seq=0`);
        t1Events = list.json.data || [];
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(t1Head?.phase, "requires_action", `expected requires_action, got ${JSON.stringify(t1Head)}`);
    assert.equal(t1Head.lease.owner_id, null, "lease must be released during Cold Hibernation");
    const toolUse = t1Events.find((e) => e.event_type === "agent.tool_use");
    assert.ok(toolUse, `expected agent.tool_use, got ${JSON.stringify(t1Events)}`);
    assert.equal(toolUse.payload.llm_mode, "wasm_wire_provider");
    assert.equal(toolUse.payload.name, "read_file");
    console.log(
      `  OK Turn 1a Tool Call + Cold Hibernation | tool=${toolUse.payload.name}(${JSON.stringify(toolUse.payload.input)}) | phase=${t1Head.phase} | lease=released | usage=${JSON.stringify(toolUse.payload.usage)}`,
    );

    const codename = `VERCEL-ORBIT-${lSuffix.slice(-4).toUpperCase()}`;
    const toolRes = await req("POST", `/v1/sessions/${sid}/events`, {
      thread_id: "main",
      events: [
        {
          type: "user.custom_tool_result",
          payload: {
            call_id: toolUse.payload.call_id,
            name: toolUse.payload.name,
            output: {
              path: "Cargo.toml",
              content: `[workspace]\nname = "open-managed-agents"\ncodename = "${codename}"\nversion = "2.0.0"\n`,
            },
          },
        },
      ],
    });
    assert.equal(toolRes.status, 201);

    let t1bEvents = [];
    const t1bDeadline = Date.now() + 45_000;
    while (Date.now() < t1bDeadline) {
      const h = await req("GET", `/v1/sessions/${sid}/threads/main`);
      if (h.json.phase === "idle" && h.json.ready_kind === "none" && Number(h.json.applied_seq) > Number(t1Head.applied_seq) + 1) {
        const list = await req("GET", `/v1/sessions/${sid}/events?thread_id=main&after_seq=0`);
        t1bEvents = list.json.data || [];
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const reply1 = [...t1bEvents].reverse().find((e) => e.event_type === "agent.message");
    assert.ok(reply1, `expected Turn 1b agent.message, got ${JSON.stringify(t1bEvents)}`);
    assert.ok(String(reply1.payload.content?.text || "").includes(codename), `missing codename ${codename}`);
    console.log(
      `  OK Turn 1b Wake -> Answer | usage=${JSON.stringify(reply1.payload.usage)} | text=${JSON.stringify(reply1.payload.content.text.slice(0, 140))}`,
    );

    const cmp = await req("POST", `/v1/sessions/${sid}/compact`, { thread_id: "main" });
    assert.equal(cmp.status, 200, `compact failed: ${JSON.stringify(cmp.json)}`);
    assert.equal(cmp.json.compacted, true);
    console.log(
      `  OK Compaction (INV-S11) | base_seq=0->${cmp.json.head.base_seq} | applied_seq=${cmp.json.head.applied_seq} | compacted_events=${cmp.json.compacted_events}`,
    );

    if (health.json.blob_backend && health.json.blob_backend !== "none") {
      const actOff = await req("POST", `/v1/sessions/${sid}/threads/main/offload`, { mode: "active" });
      assert.equal(actOff.status, 200, `active offload failed: ${JSON.stringify(actOff.json)}`);
      assert.equal(actOff.json.offloaded, true);
      assert.ok(Number(actOff.json.gc_deleted_rows) > 0, "active offload must GC hot rows");
      const freeze = await req("POST", `/v1/sessions/${sid}/threads/main/offload`, { mode: "freeze" });
      assert.equal(freeze.status, 200, `freeze failed: ${JSON.stringify(freeze.json)}`);
      assert.equal(freeze.json.offloaded, true);
      assert.ok(Number(freeze.json.gc_deleted_rows) >= 1, "dormant freeze must GC remaining hot summary row");
      const stitched = await req("GET", `/v1/sessions/${sid}/events?thread_id=main&after_seq=0`);
      assert.equal(stitched.status, 200);
      assert.equal(
        stitched.json.data.length,
        Number(cmp.json.head.applied_seq),
        `expected ${cmp.json.head.applied_seq} stitched events from ${actOff.json.backend}`,
      );
      console.log(
        `  OK Cold Offload & Freeze (${actOff.json.backend}) | active_to=${actOff.json.archived_to_seq} (gc=${actOff.json.gc_deleted_rows}) | freeze_to=${freeze.json.archived_to_seq} (gc=${freeze.json.gc_deleted_rows}) | stitched=${stitched.json.data.length}/${cmp.json.head.applied_seq}`,
      );
    }

    const preWakeSeq = Number(cmp.json.head.applied_seq);
    const wake = await req("POST", `/v1/sessions/${sid}/events`, {
      thread_id: "main",
      events: [
        {
          type: "user.message",
          payload: {
            text: "Without calling any tool, repeat the exact workspace codename from our earlier Cargo.toml inspection.",
          },
        },
      ],
    });
    assert.equal(wake.status, 201);

    let t2Events = [];
    const t2Deadline = Date.now() + 45_000;
    while (Date.now() < t2Deadline) {
      const h = await req("GET", `/v1/sessions/${sid}/threads/main`);
      if (h.json.phase === "idle" && h.json.ready_kind === "none" && Number(h.json.applied_seq) > preWakeSeq + 1) {
        const list = await req("GET", `/v1/sessions/${sid}/events?thread_id=main&after_seq=${preWakeSeq}`);
        t2Events = list.json.data || [];
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const reply2 = [...t2Events].reverse().find((e) => e.event_type === "agent.message");
    assert.ok(reply2, `expected Turn 2 agent.message, got ${JSON.stringify(t2Events)}`);
    if (health.json.blob_backend && health.json.blob_backend !== "none") {
      assert.ok(
        Number(reply2.payload.cold_hydrated_segments ?? 0) >= 1,
        `expected cold_hydrated_segments >= 1 from ${health.json.blob_backend}, got ${JSON.stringify(reply2.payload)}`,
      );
    }
    assert.ok(String(reply2.payload.content?.text || "").includes(codename), `Turn 2 missed ${codename}`);
    console.log(
      `  OK Turn 2 Wake-on-Write Lazy Hydration | cold_hydrated_segments=${reply2.payload.cold_hydrated_segments} | usage=${JSON.stringify(reply2.payload.usage)} | text=${JSON.stringify(reply2.payload.content.text.slice(0, 140))}\n`,
    );
  }

  console.log("ALL VERCEL SERVERLESS LIVE E2E TESTS PASSED!");
}

main().catch((err) => {
  console.error("\nVERCEL E2E TEST FAILED:", err);
  process.exit(1);
});
