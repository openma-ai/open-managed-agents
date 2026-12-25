#!/usr/bin/env node
/**
 * Black-box E2E & WASM Overhead Verification Suite for OpenMA v2 Cloudflare Workers.
 * Works identically against local `wrangler dev --local` (workerd) and live `*.workers.dev`.
 *
 * Usage:
 *   node deploy/cloudflare/test-live.mjs <base-url> [api-key] [--llm-model MiniMax-M4] [--llm-provider anthropic]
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

const BASE = (positional[0] || "http://127.0.0.1:8788").replace(/\/+$/, "");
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
    `  OK ${cas.json.hot_store_mode || "D1"} 6-CAS (${cas.rttMs}ms RTT, worker=${cas.json.elapsed_ms}ms) | dedupe_rejected=${cas.json.duplicate_rejected} | stale_epoch_rejected=${cas.json.stale_epoch_rejected ?? cas.json.stale_epoch_rolled_back} | cold_park=${cas.json.parked_phase} (lease_released=${cas.json.lease_released_on_park}) -> woken=${cas.json.woken_phase}/${cas.json.woken_ready_kind}`,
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
    `  OK POST /events (${append.rttMs}ms RTT) | shard=${append.json.do_burst.shard || "d1"} | DO burst=${append.json.do_burst.do_burst_ms}ms | queue_enqueued=${append.json.do_burst.queue_enqueued}`,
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

  if (llmModel) {
    console.log(
      `==> [6/6] Live LLM (${llmProvider}/${llmModel}) Multi-Turn Tool Call + Cold Hibernation + Compaction + R2 Offload/Freeze + Wake-on-Write Lazy Hydration`,
    );
    const lSuffix = `llm_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    const lAgt = await req("POST", "/v1/agents", {
      agent_id: `agt_${lSuffix}`,
      name: `Live ${llmModel} Agent`,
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
      session_id: `sess_${lSuffix}`,
      agent_id: lAgt.json.agent_id,
      config: { shield_level: "Standard", max_steps: 8 },
    });
    assert.equal(lSess.status, 201, `create llm session failed: ${JSON.stringify(lSess.json)}`);
    const sid = lSess.json.session_id;

    // Turn 1a: Ask LLM to call read_file -> expect Cold Hibernation (`phase === "requires_action"`)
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
      assert.equal(h.status, 200);
      t1Head = h.json;
      if (t1Head.phase === "requires_action" || (Number(t1Head.applied_seq) >= 3 && t1Head.phase === "idle" && t1Head.ready_kind === "none")) {
        const list = await req("GET", `/v1/sessions/${sid}/events?thread_id=main&after_seq=0`);
        t1Events = list.json.data || [];
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(t1Head, "turn1 timed out");
    assert.equal(
      t1Head.phase,
      "requires_action",
      `expected Cold Hibernation phase=requires_action, got head=${JSON.stringify(t1Head)} events=${JSON.stringify(t1Events)}`,
    );
    assert.equal(t1Head.lease.owner_id, null, "lease MUST be released during Cold Hibernation");
    assert.ok(Number(t1Head.open_calls_count) >= 1, "expected open_calls_count >= 1");

    const toolUse = t1Events.find((e) => e.event_type === "agent.tool_use");
    assert.ok(toolUse, `expected agent.tool_use event, got ${JSON.stringify(t1Events)}`);
    assert.equal(toolUse.payload.llm_mode, "wasm_wire_provider", "must run real LLM via WASM wire codec");
    assert.equal(toolUse.payload.name, "read_file");
    assert.ok(Number(toolUse.payload.usage?.input_tokens ?? 0) > 0, "expected real input_tokens > 0");
    assert.ok(Number(toolUse.payload.usage?.output_tokens ?? 0) > 0, "expected real output_tokens > 0");
    assert.ok(Number(toolUse.payload.usage?.cost_picodollars ?? 0) > 0, "expected real picodollar cost > 0");
    console.log(
      `  OK Turn 1a Tool Call + Cold Hibernation | tool=${toolUse.payload.name}(${JSON.stringify(toolUse.payload.input)}) | call_id=${toolUse.payload.call_id} | phase=${t1Head.phase} | lease=released | usage=${JSON.stringify(toolUse.payload.usage)}`,
    );

    // Turn 1b: Supply `user.custom_tool_result` -> wake parked thread -> final answer citing synthetic codename
    const codename = `OPENMA-NEBULA-${lSuffix.slice(-4).toUpperCase()}`;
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
    assert.equal(toolRes.status, 201, `tool result append failed: ${JSON.stringify(toolRes.json)}`);

    let t1bEvents = [];
    let t1bHead = null;
    const t1bDeadline = Date.now() + 45_000;
    while (Date.now() < t1bDeadline) {
      const h = await req("GET", `/v1/sessions/${sid}/threads/main`);
      t1bHead = h.json;
      if (t1bHead.phase === "idle" && t1bHead.ready_kind === "none" && Number(t1bHead.applied_seq) > Number(t1Head.applied_seq) + 1) {
        const list = await req("GET", `/v1/sessions/${sid}/events?thread_id=main&after_seq=0`);
        t1bEvents = list.json.data || [];
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const reply1 = [...t1bEvents].reverse().find((e) => e.event_type === "agent.message");
    assert.ok(reply1, `expected Turn 1b agent.message, got ${JSON.stringify(t1bEvents)}`);
    assert.equal(reply1.payload.llm_mode, "wasm_wire_provider");
    assert.ok(
      String(reply1.payload.content?.text || "").includes(codename),
      `expected reply1 to mention '${codename}', got: ${reply1.payload.content?.text}`,
    );
    console.log(
      `  OK Turn 1b Wake -> Answer | usage=${JSON.stringify(reply1.payload.usage)} | text=${JSON.stringify(reply1.payload.content.text.slice(0, 140))}`,
    );

    // Step 6c: Explicit Compaction (`POST /v1/sessions/:id/compact`, INV-S11)
    const cmp = await req("POST", `/v1/sessions/${sid}/compact`, { thread_id: "main" });
    assert.equal(cmp.status, 200, `compact failed: ${JSON.stringify(cmp.json)}`);
    assert.equal(cmp.json.compacted, true);
    assert.ok(Number(cmp.json.head.base_seq) > 0, "base_seq must advance on compaction");
    console.log(
      `  OK Compaction (INV-S11) | base_seq=0->${cmp.json.head.base_seq} | applied_seq=${cmp.json.head.applied_seq} | compacted_events=${cmp.json.compacted_events}`,
    );

    // Step 6d: Active Cold Offload to Real R2 (`archived_seq == base_seq`, summary stays hot!)
    const actOff = await req("POST", `/v1/sessions/${sid}/threads/main/offload`, { mode: "active" });
    assert.equal(actOff.status, 200, `active offload failed: ${JSON.stringify(actOff.json)}`);
    assert.equal(actOff.json.offloaded, true);
    assert.equal(actOff.json.backend, "cloudflare_r2");
    assert.equal(Number(actOff.json.archived_to_seq), Number(cmp.json.head.base_seq));
    assert.equal(Number(actOff.json.head.archived_seq), Number(cmp.json.head.base_seq));
    assert.ok(Number(actOff.json.gc_deleted_rows) > 0, "active offload must GC archived hot rows");
    console.log(
      `  OK Active R2 Offload (${actOff.json.backend}) | archived_seq=0->${actOff.json.archived_to_seq} | gc_deleted_rows=${actOff.json.gc_deleted_rows} | manifest=${actOff.json.manifest_blob_key}`,
    );

    // Step 6e: Dormant Full Freeze to Real R2 (`archived_seq == applied_seq`, 0 hot rows left!)
    const freeze = await req("POST", `/v1/sessions/${sid}/threads/main/offload`, { mode: "freeze" });
    assert.equal(freeze.status, 200, `dormant freeze failed: ${JSON.stringify(freeze.json)}`);
    assert.equal(freeze.json.offloaded, true);
    assert.equal(freeze.json.operation, "dormant_full_freeze");
    assert.equal(Number(freeze.json.archived_to_seq), Number(cmp.json.head.applied_seq));
    assert.equal(Number(freeze.json.head.archived_seq), Number(cmp.json.head.applied_seq));
    assert.ok(Number(freeze.json.gc_deleted_rows) >= 1, "dormant freeze must GC remaining hot summary row");
    console.log(
      `  OK Dormant R2 Freeze (0 hot rows!) | archived_seq=${actOff.json.archived_to_seq}->${freeze.json.archived_to_seq} | gc_deleted_rows=${freeze.json.gc_deleted_rows} | segment=${freeze.json.segment_blob_key}`,
    );

    // Verify full transparent stitched read from R2 (`GET /events`)
    const stitched = await req("GET", `/v1/sessions/${sid}/events?thread_id=main&after_seq=0`);
    assert.equal(stitched.status, 200);
    assert.equal(
      stitched.json.data.length,
      Number(cmp.json.head.applied_seq),
      `expected ${cmp.json.head.applied_seq} stitched cold events from R2, got ${stitched.json.data.length}`,
    );
    const filtered = await req("GET", `/v1/sessions/${sid}/events?types=agent.message`);
    assert.equal(filtered.status, 200);
    assert.ok(filtered.json.data.length >= 1, "type-filtered cold read must return agent.message");
    console.log(
      `  OK Transparent R2 Read Stitching | total_stitched=${stitched.json.data.length}/${cmp.json.head.applied_seq} | zone_map_filtered_agent_msgs=${filtered.json.data.length}`,
    );

    // Step 6f: Wake-on-Write from 0-Hot-Row Dormant Freeze -> Lazy R2 Hydration -> Real LLM Recall!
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
    assert.equal(wake.status, 201, `wake append failed: ${JSON.stringify(wake.json)}`);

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
    assert.ok(reply2, `expected Turn 2 hydrated agent.message, got ${JSON.stringify(t2Events)}`);
    assert.equal(reply2.payload.llm_mode, "wasm_wire_provider");
    assert.ok(
      Number(reply2.payload.cold_hydrated_segments ?? 0) >= 1,
      `expected cold_hydrated_segments >= 1 from R2, got ${JSON.stringify(reply2.payload)}`,
    );
    assert.ok(
      String(reply2.payload.content?.text || "").includes(codename),
      `expected R2-hydrated reply2 to recall '${codename}', got: ${reply2.payload.content?.text}`,
    );
    console.log(
      `  OK Turn 2 Wake-on-Write R2 Lazy Hydration! | cold_hydrated_segments=${reply2.payload.cold_hydrated_segments} | usage=${JSON.stringify(reply2.payload.usage)} | text=${JSON.stringify(reply2.payload.content.text.slice(0, 140))}\n`,
    );
  }

  console.log("ALL CLOUDFLARE WORKERS LIVE E2E TESTS PASSED!");
}

main().catch((err) => {
  console.error("\nCLOUDFLARE E2E TEST FAILED:", err);
  process.exit(1);
});
