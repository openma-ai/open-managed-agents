#!/usr/bin/env node
/**
 * Local zero-network verification of `deploy/vercel` Ring 1 WASM bridge + handler + Vercel rewrite adapter.
 */

import assert from "node:assert/strict";
import * as zlib from "node:zlib";
import {
  createMemoryBlobPort,
  createR2BlobPort,
  createS3BlobPort,
  createVercelBlobPort,
  createWasmZstdCodec,
  decodeStoredEventPayload,
  encodeColdSegmentJsonl,
  encodeColdSegmentSeekableZstd,
  encodeStoredEventPayloadAsync,
  externalizeEventPayloads,
  fnv128Hex,
  hydrateEventPayloads,
  parseSeekableZstdFooter,
  readColdThreadEvents,
  resolveZstdCodec,
  signAwsSigV4,
} from "./src/blob-port.mjs";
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

  //    (d2) INV-S29 / INV-L29: NonIdempotent POST fails closed Ambiguous after 1 attempt & releases permit;
  //         POST with Idempotency-Key retries 503 cleanly up to maxAttempts!
  {
    const singleSlotPort = createHttpPort({ maxInFlight: 1, defaultTimeoutMs: 500, maxAttempts: 3 });
    let nonIdemAttempts = 0;
    await assert.rejects(
      () =>
        singleSlotPort.executeHttpRequest(
          { url: "https://webhook.test/charge", method: "POST", body: { amount: 100 } },
          {
            fetchImpl: async () => {
              nonIdemAttempts += 1;
              return new Response("upstream gateway 503", { status: 503 });
            },
          },
        ),
      (err) => err && err.ambiguous === true && err.code === "outbound_http_ambiguous" && err.attempts === 1,
    );
    assert.equal(nonIdemAttempts, 1, "NonIdempotent POST must NEVER retry on 503");

    let idemKeyAttempts = 0;
    const okResp = await singleSlotPort.executeHttpRequest(
      {
        url: "https://webhook.test/charge",
        method: "POST",
        headers: { "Idempotency-Key": "idem_v2_retry_ok" },
        body: { amount: 100 },
      },
      {
        fetchImpl: async () => {
          idemKeyAttempts += 1;
          if (idemKeyAttempts === 1) {
            return new Response("transient 503", { status: 503 });
          }
          return new Response('{"charged":true}', { status: 200 });
        },
      },
    );
    assert.equal(idemKeyAttempts, 2, "POST with Idempotency-Key must retry transient 503");
    assert.equal(okResp.attempts, 2);
    assert.equal(okResp.idempotency, "SafeIdempotent");
  }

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

  // 8. Verify Unified Ring 3 Cloud BlobPort (`blob-port.mjs`):
  //    (a) Pure Web Crypto AWS SigV4 matches the exact official AWS S3 GetObject test vector
  const sigHeaders = await signAwsSigV4({
    method: "GET",
    host: "examplebucket.s3.amazonaws.com",
    canonicalUri: "/test.txt",
    extraHeaders: { range: "bytes=0-9" },
    region: "us-east-1",
    service: "s3",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    amzDate: "20130524T000000Z",
    dateStamp: "20130524",
  });
  assert.equal(
    sigHeaders.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );

  //    (b) Verify S3 SigV4, R2 binding, and Vercel Blob adapters roundtrip put/get/head/delete
  const fakeS3Objects = new Map();
  const s3Port = createS3BlobPort({
    endpoint: "https://acct.r2.cloudflarestorage.com",
    bucket: "openma-cold",
    region: "auto",
    accessKeyId: "r2_key",
    secretAccessKey: "r2_secret",
    fetchImpl: async (u, init) => {
      assert.ok(init.headers.authorization.startsWith("AWS4-HMAC-SHA256 Credential=r2_key/"));
      if (init.method === "PUT") {
        fakeS3Objects.set(u, new Uint8Array(init.body));
        return new Response("", { status: 200 });
      }
      if (init.method === "GET") {
        const b = fakeS3Objects.get(u);
        if (!b) return new Response("", { status: 404 });
        const range = init.headers?.range;
        if (range && range.startsWith("bytes=")) {
          const [a, z] = range.slice(6).split("-").map(Number);
          return new Response(b.slice(a, z + 1), { status: 206 });
        }
        return new Response(b, { status: 200 });
      }
      if (init.method === "HEAD") {
        const b = fakeS3Objects.get(u);
        return b
          ? new Response(null, { status: 200, headers: { "content-length": String(b.byteLength) } })
          : new Response(null, { status: 404 });
      }
      if (init.method === "DELETE") {
        return new Response(null, { status: fakeS3Objects.delete(u) ? 204 : 404 });
      }
      return new Response("", { status: 405 });
    },
  });
  await s3Port.put("events/default/s1/main/seg.jsonl", "{\"ok\":1}\n", fnv128Hex("{\"ok\":1}\n"));
  assert.equal(new TextDecoder().decode(await s3Port.get("events/default/s1/main/seg.jsonl")), "{\"ok\":1}\n");
  assert.equal(new TextDecoder().decode(await s3Port.getRange("events/default/s1/main/seg.jsonl", 2, 4)), "ok\":");
  assert.equal((await s3Port.head("events/default/s1/main/seg.jsonl")).size_bytes, 9);
  assert.equal(await s3Port.delete("events/default/s1/main/seg.jsonl"), true);

  const r2Map = new Map();
  const r2Port = createR2BlobPort({
    put: async (k, v, opts) => r2Map.set(k, { bytes: new Uint8Array(v), meta: opts?.customMetadata }),
    get: async (k, opts) => {
      if (!r2Map.has(k)) return null;
      const b = r2Map.get(k).bytes;
      if (opts?.range) {
        const slice = b.slice(opts.range.offset, opts.range.offset + opts.range.length);
        return { arrayBuffer: async () => slice.buffer };
      }
      return { arrayBuffer: async () => b.buffer };
    },
    head: async (k) =>
      r2Map.has(k) ? { size: r2Map.get(k).bytes.byteLength, customMetadata: r2Map.get(k).meta } : null,
    delete: async (k) => r2Map.delete(k),
  });
  await r2Port.put("events/r2/a.jsonl", "r2data", "sha_r2");
  assert.equal(new TextDecoder().decode(await r2Port.get("events/r2/a.jsonl")), "r2data");
  assert.equal(new TextDecoder().decode(await r2Port.getRange("events/r2/a.jsonl", 2, 4)), "data");

  const vercelBlobMap = new Map();
  const vBlobPort = createVercelBlobPort({
    token: "vercel_blob_rw_store123_secret",
    fetchImpl: async (u, init) => {
      assert.equal(init.headers.authorization, "Bearer vercel_blob_rw_store123_secret");
      if (init.method === "PUT") {
        assert.equal(init.headers["x-vercel-blob-access"], "private");
        assert.equal(init.headers["x-api-version"], "13");
        const pathname = new URL(u).searchParams.get("pathname");
        assert.ok(pathname, "Vercel Blob v13 PUT must pass ?pathname=");
        const urlOut = `https://store123.private.blob.vercel-storage.com/${pathname}`;
        vercelBlobMap.set(urlOut, new Uint8Array(init.body));
        return new Response(JSON.stringify({ url: urlOut, pathname }), { status: 200 });
      }
      if (init.method === "GET") {
        const b = vercelBlobMap.get(u);
        if (!b) return new Response("", { status: 404 });
        const range = init.headers?.range;
        if (range && range.startsWith("bytes=")) {
          const [a, z] = range.slice(6).split("-").map(Number);
          return new Response(b.slice(a, z + 1), { status: 206 });
        }
        return new Response(b, { status: 200 });
      }
      return new Response("{}", { status: 200 });
    },
  });
  await vBlobPort.put("events/vb/a.jsonl", "vbdata", "sha_vb");
  assert.equal(new TextDecoder().decode(await vBlobPort.get("events/vb/a.jsonl")), "vbdata");
  assert.equal(new TextDecoder().decode(await vBlobPort.getRange("events/vb/a.jsonl", 2, 4)), "data");

  //    (c) Live Vercel handler cold offload + Zone-Map transparent cold+hot stitched read!
  const memBlobs = createMemoryBlobPort();
  const coldRows = [
    {
      workspace_id: "default",
      session_id: "sess_cold",
      thread_id: "main",
      thread_seq: 1,
      event_id: "ev_c1",
      event_type: "user.message",
      dedupe_key: null,
      payload_json: JSON.stringify({ text: "old msg" }),
      created_at_ms: 1000,
    },
    {
      workspace_id: "default",
      session_id: "sess_cold",
      thread_id: "main",
      thread_seq: 2,
      event_id: "ev_c2",
      event_type: "agent.tool_result",
      dedupe_key: null,
      payload_json: JSON.stringify({ ok: true }),
      created_at_ms: 1001,
    },
    {
      workspace_id: "default",
      session_id: "sess_cold",
      thread_id: "main",
      thread_seq: 3,
      event_id: "ev_c3",
      event_type: "session.compaction",
      dedupe_key: null,
      payload_json: JSON.stringify({ summary: "compacted" }),
      created_at_ms: 1002,
    },
  ];
  const coldHead = {
    workspace_id: "default",
    session_id: "sess_cold",
    thread_id: "main",
    applied_seq: 3,
    base_seq: 2,
    settled_seq: 3,
    calls_settled_seq: 3,
    last_input_seq: 1,
    consumed_input_seq: 1,
    outcome_seq: 0,
    outcome_iteration: 0,
    interrupt_seq: 0,
    active_turn_id: null,
    phase: "idle",
    ready_kind: "none",
    wake_at_ms: null,
    open_calls_count: 0,
    archived_seq: 0,
    archive_manifest_key: null,
    updated_at_ms: 1002,
  };
  let hotSqlRows = [...coldRows];
  const coldPool = {
    connect: async () => mockClient,
    query: async (sql, params = []) => {
      if (sql.includes("UPDATE session_threads SET archived_seq")) {
        coldHead.archived_seq = Number(params[0]);
        coldHead.archive_manifest_key = params[1];
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("DELETE FROM session_events")) {
        const before = hotSqlRows.length;
        hotSqlRows = hotSqlRows.filter((r) => r.thread_seq > coldHead.archived_seq);
        return { rows: [], rowCount: before - hotSqlRows.length };
      }
      if (sql.includes("FROM session_threads") && sql.includes("ORDER BY thread_id")) {
        return { rows: [coldHead], rowCount: 1 };
      }
      if (sql.includes("FROM session_threads")) {
        return { rows: [coldHead], rowCount: 1 };
      }
      if (sql.includes("FROM session_events")) {
        const afterSeq = Number(params[3] ?? 0);
        const filtered = hotSqlRows.filter((r) => r.thread_seq > afterSeq);
        return { rows: filtered, rowCount: filtered.length };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const offRes = await handleRequest(
    new Request("https://local.test/v1/sessions/sess_cold/threads/main/offload", {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ mode: "active" }),
    }),
    { env: {}, pool: coldPool, blobPort: memBlobs },
  );
  assert.equal(offRes.status, 200);
  assert.ok(offRes.headers.get("server-timing")?.includes("total;dur="), "POST /offload must emit Server-Timing");
  assert.equal(offRes.headers.get("access-control-expose-headers"), "server-timing");
  const offJson = await offRes.json();
  assert.equal(offJson.offloaded, true);
  assert.equal(offJson.encoding, "seekable_zstd");
  assert.ok(offJson.segment_blob_key.endsWith(".jsonl.zst"));
  assert.equal(offJson.frame_count, 1);
  assert.equal(offJson.archived_to_seq, 2);
  assert.equal(offJson.gc_deleted_rows, 2);
  assert.equal(hotSqlRows.length, 1, "only seq=3 must remain hot in SQL after active offload");
  const zstRaw = await memBlobs.get(offJson.segment_blob_key);
  assert.equal(parseSeekableZstdFooter(zstRaw).length, 1);

  // Full session read transparently stitches cold [1, 2] from Seekable Zstd BlobPort + hot [3] from SQL!
  const stitchedRes = await handleRequest(
    new Request("https://local.test/v1/sessions/sess_cold/events", { headers: authHeaders }),
    { env: {}, pool: coldPool, blobPort: memBlobs },
  );
  assert.equal(stitchedRes.status, 200);
  const stitchedTiming = stitchedRes.headers.get("server-timing") || "";
  assert.ok(stitchedTiming.includes("db;dur=") && stitchedTiming.includes("oss;dur=") && stitchedTiming.includes("total;dur="), "GET /events must emit Server-Timing breakdown");
  const stitched = await stitchedRes.json();
  assert.deepEqual(
    stitched.data.map((e) => e.thread_seq),
    [1, 2, 3],
  );

  //    (d) Byte-for-byte Tri-Runtime Cross-Interop (Rust/WASM ruzstd <-> Node C libzstd) +
  //        Multi-frame Zone-Map HTTP Range Pruning + Legacy `.jsonl` Backwards Compatibility!
  const wasmCodec = createWasmZstdCodec(dispatchWasm);
  const nodeCodec = await resolveZstdCodec({ dispatchWasm });
  assert.equal(nodeCodec.name, "node_zlib");

  const interopEvents = Array.from({ length: 12 }, (_, idx) => {
    const seq = idx + 1;
    const event_type =
      seq <= 4 ? "user.message" : seq <= 8 ? "agent.tool_result" : "agent.message";
    return {
      workspace_id: "default",
      session_id: "sess_interop",
      thread_id: "main",
      thread_seq: seq,
      event_id: `ev_i_${seq}`,
      event_type,
      dedupe_key: null,
      payload: {
        seq,
        text: "cross-runtime seekable zstd payload repeated for compression ".repeat(8),
      },
      created_at_ms: 5000 + seq * 10,
    };
  });

  // Direction A: Rust/WASM (`ruzstd`) encodes 3-frame Seekable Zstd -> Node native `zlib.zstdDecompressSync`
  // decodes the ENTIRE archive directly (automatically skipping Skippable Seek Table Frame!)
  const wasmEncoded = encodeColdSegmentSeekableZstd(
    interopEvents,
    "events/default/sess_interop/main/seg-wasm.jsonl.zst",
    { zstdCodec: wasmCodec, targetFrameBytes: 1024 * 1024, maxEventsPerFrame: 4 },
  );
  assert.equal(wasmEncoded.descriptor.frames.length, 3);
  assert.ok(
    wasmEncoded.bytes.byteLength * 3 < wasmEncoded.descriptor.uncompressed_size_bytes,
    "WASM Seekable Zstd must achieve >3x compression on repetitive JSONL",
  );
  const seekEntries = parseSeekableZstdFooter(wasmEncoded.bytes);
  assert.equal(seekEntries.length, 3);
  const nodeFullDecompressed = new TextDecoder().decode(zlib.zstdDecompressSync(wasmEncoded.bytes));
  const nodeParsedEvents = nodeFullDecompressed
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(nodeParsedEvents.length, 12);
  assert.equal(nodeParsedEvents[11].thread_seq, 12);

  // Direction B: Node `node:zlib` encodes 3-frame Seekable Zstd -> Rust/WASM (`ruzstd`) reads
  // ONLY Frame 1 via HTTP Range pruning (skipping Frames 0 & 2 completely)!
  const nodeEncoded = encodeColdSegmentSeekableZstd(
    interopEvents,
    "events/default/sess_interop/main/seg-node.jsonl.zst",
    { zstdCodec: nodeCodec, targetFrameBytes: 1024 * 1024, maxEventsPerFrame: 4 },
  );
  const spyBase = createMemoryBlobPort();
  let rangeCalls = 0;
  let fullGets = 0;
  const spyBlobs = {
    backend: "memory_spy",
    put: (k, d, s) => spyBase.put(k, d, s),
    head: (k) => spyBase.head(k),
    delete: (k) => spyBase.delete(k),
    get: async (k) => {
      fullGets += 1;
      return spyBase.get(k);
    },
    getRange: async (k, off, len) => {
      rangeCalls += 1;
      return spyBase.getRange(k, off, len);
    },
  };
  await spyBlobs.put(
    nodeEncoded.descriptor.blob_key,
    nodeEncoded.bytes,
    nodeEncoded.descriptor.digest_fnv128,
  );
  const interopManifestKey = "events/default/sess_interop/main/manifest-00000000000000000012.json";
  await spyBlobs.put(
    interopManifestKey,
    JSON.stringify({
      version: 1,
      workspace_id: "default",
      session_id: "sess_interop",
      thread_id: "main",
      archived_seq: 12,
      updated_at_ms: 9999,
      segments: [nodeEncoded.descriptor],
    }),
  );

  const partialWasmRead = await readColdThreadEvents({
    blobPort: spyBlobs,
    head: { archived_seq: 12, archive_manifest_key: interopManifestKey },
    afterSeq: 0,
    typeSet: new Set(["agent.tool_result"]),
    zstdCodec: wasmCodec,
  });
  assert.equal(fullGets, 1, "first read fetches manifest once; segment uses getRange");
  assert.equal(rangeCalls, 1, "only matching Frame 1 should be Range-fetched");
  assert.equal(partialWasmRead.coldFramesFetched, 1);
  assert.equal(partialWasmRead.skippedFramesByZoneMap, 2);
  assert.ok(partialWasmRead.coldBytesFetched < nodeEncoded.bytes.byteLength);
  assert.deepEqual(
    partialWasmRead.events.map((e) => e.thread_seq),
    [5, 6, 7, 8],
  );

  // Second read hits immutable manifest LRU cache -> ZERO manifest GETs (2 hops -> 1 Range hop)!
  await readColdThreadEvents({
    blobPort: spyBlobs,
    head: { archived_seq: 12, archive_manifest_key: interopManifestKey },
    afterSeq: 0,
    typeSet: new Set(["agent.tool_result"]),
    zstdCodec: wasmCodec,
  });
  assert.equal(fullGets, 1, "immutable manifest LRU cache must serve second read with 0 manifest GETs");
  assert.equal(rangeCalls, 2);

  // Inline `zst1:<base64>` storage payload codec: small stays plaintext, medium compresses strictly smaller,
  // and decodes identically across Node zlib & Rust WASM!
  const smallPayload = { epoch: 1, owner_id: "c1" };
  const smallEncoded = await encodeStoredEventPayloadAsync(smallPayload, { dispatchWasm });
  assert.equal(smallEncoded.startsWith("zst1:"), false);
  assert.deepEqual(decodeStoredEventPayload(smallEncoded), smallPayload);

  const medPayload = {
    call_id: "c_inline",
    text: "inline zst1 stored payload compression test across PG/D1/SQLite ".repeat(40),
  };
  const medEncoded = await encodeStoredEventPayloadAsync(medPayload, { dispatchWasm });
  assert.equal(medEncoded.startsWith("zst1:"), true);
  assert.ok(medEncoded.length * 4 < JSON.stringify(medPayload).length);
  assert.deepEqual(decodeStoredEventPayload(medEncoded, { zstdCodec: wasmCodec }), medPayload);

  // Legacy `.jsonl` backwards compatibility: manifest without `encoding`/`frames` still decodes cleanly!
  const legacyEnc = encodeColdSegmentJsonl(
    interopEvents.slice(0, 2),
    "events/default/sess_legacy/main/seg-00000000000000000001-00000000000000000002.jsonl",
  );
  const { encoding: _e, frames: _f, uncompressed_size_bytes: _u, ...legacyDesc } = legacyEnc.descriptor;
  await spyBlobs.put(legacyDesc.blob_key, legacyEnc.bytes, legacyDesc.digest_fnv128);
  const legacyManifestKey = "events/default/sess_legacy/main/manifest-00000000000000000002.json";
  await spyBlobs.put(
    legacyManifestKey,
    JSON.stringify({
      version: 1,
      workspace_id: "default",
      session_id: "sess_legacy",
      thread_id: "main",
      archived_seq: 2,
      updated_at_ms: 9999,
      segments: [legacyDesc],
    }),
  );
  const legacyRead = await readColdThreadEvents({
    blobPort: spyBlobs,
    head: { archived_seq: 2, archive_manifest_key: legacyManifestKey },
    afterSeq: 0,
  });
  assert.deepEqual(
    legacyRead.events.map((e) => e.thread_seq),
    [1, 2],
  );

  // 10. Verify full Kernel Management Plane CRUD (Vaults/Credentials zero-leak, Memory CAS + Redaction,
  //     Skills versioning, Files + BlobPort content preview, and Usage totals)
  const memDb = {
    agents: [],
    agent_versions: [],
    sessions: [],
    bonds: [],
    session_threads: [],
    session_events: [],
    vaults: [],
    credentials: [],
    skills: [],
    skill_versions: [],
    files: [],
    memory_stores: [],
    memories: [],
    memory_versions: [],
    usage_events: [
      {
        workspace_id: "default",
        usage_event_id: "use_1",
        session_id: "sess_1",
        thread_id: "main",
        provider: "anthropic",
        model: "MiniMax-M4",
        input_tokens: 150,
        output_tokens: 50,
        cost_picodollars: 1_200_000_000,
        created_at_ms: 1000,
      },
    ],
  };
  const crudQuery = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("BEGIN") || s.startsWith("COMMIT") || s.startsWith("ROLLBACK")) {
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith("INSERT INTO agents")) {
      const [workspace_id, agent_id, name, latest_version, created_at_ms, updated_at_ms] = params;
      memDb.agents.push({ workspace_id, agent_id, name, latest_version, archived_at_ms: null, created_at_ms, updated_at_ms });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("INSERT INTO agent_versions")) {
      const [workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms] = params;
      memDb.agent_versions.push({ workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE agents SET name =")) {
      const [workspace_id, agent_id, name, nextVer, updated_at_ms, curVer] = params;
      const a = memDb.agents.find((x) => x.workspace_id === workspace_id && x.agent_id === agent_id && x.latest_version === curVer);
      if (!a) return { rows: [], rowCount: 0 };
      a.name = name;
      a.latest_version = nextVer;
      a.updated_at_ms = updated_at_ms;
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE agents SET archived_at_ms")) {
      const [workspace_id, agent_id, nowMs] = params;
      const a = memDb.agents.find((x) => x.workspace_id === workspace_id && x.agent_id === agent_id);
      if (!a) return { rows: [], rowCount: 0 };
      a.archived_at_ms = a.archived_at_ms ?? nowMs;
      a.updated_at_ms = nowMs;
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("FROM agents a JOIN agent_versions v")) {
      const rows = memDb.agents
        .filter((a) => a.workspace_id === params[0] && (params.length < 2 || a.agent_id === params[1]))
        .map((a) => {
          const v = memDb.agent_versions.find((x) => x.workspace_id === a.workspace_id && x.agent_id === a.agent_id && x.version === a.latest_version);
          return { ...a, version: a.latest_version, provider: v.provider, model: v.model, harness: v.harness, spec_json: v.spec_json };
        });
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM agents WHERE workspace_id = $1 AND agent_id = $2")) {
      const rows = memDb.agents.filter((a) => a.workspace_id === params[0] && a.agent_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM agent_versions WHERE workspace_id = $1 AND agent_id = $2")) {
      const rows = memDb.agent_versions
        .filter((v) => v.workspace_id === params[0] && v.agent_id === params[1])
        .sort((a, b) => a.version - b.version);
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("INSERT INTO sessions")) {
      const [workspace_id, session_id, agent_id, agent_version, config_json, created_at_ms, updated_at_ms] = params;
      memDb.sessions.push({ workspace_id, session_id, agent_id, agent_version, config_json, status: "idle", created_at_ms, updated_at_ms });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE sessions SET config_json")) {
      const [workspace_id, session_id, config_json, updated_at_ms] = params;
      const sess = memDb.sessions.find((x) => x.workspace_id === workspace_id && x.session_id === session_id);
      if (!sess) return { rows: [], rowCount: 0 };
      sess.config_json = config_json;
      sess.updated_at_ms = updated_at_ms;
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("FROM sessions WHERE workspace_id = $1 AND session_id = $2")) {
      const rows = memDb.sessions.filter((x) => x.workspace_id === params[0] && x.session_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("INSERT INTO bonds")) {
      const [workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms] = params;
      const idx = memDb.bonds.findIndex((b) => b.workspace_id === workspace_id && b.bond_id === bond_id);
      const rec = { workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms };
      if (idx >= 0) memDb.bonds[idx] = rec;
      else memDb.bonds.push(rec);
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("FROM bonds WHERE workspace_id = $1 AND bond_id = $2")) {
      const rows = memDb.bonds.filter((b) => b.workspace_id === params[0] && b.bond_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM bonds WHERE workspace_id = $1")) {
      const rows = memDb.bonds.filter((b) => b.workspace_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("DELETE FROM bonds")) {
      const before = memDb.bonds.length;
      memDb.bonds = memDb.bonds.filter((b) => !(b.workspace_id === params[0] && b.bond_id === params[1]));
      return { rows: [], rowCount: before - memDb.bonds.length };
    }
    if (s.includes("FROM session_threads") && s.includes("ORDER BY thread_id")) {
      const rows = memDb.session_threads.filter((t) => t.workspace_id === params[0] && t.session_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM session_events")) {
      const rows = memDb.session_events.filter(
        (e) => e.workspace_id === params[0] && e.session_id === params[1] && (!params[2] || e.thread_id === params[2]),
      );
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("INSERT INTO vaults")) {
      const [workspace_id, vault_id, name, created_at_ms, updated_at_ms] = params;
      memDb.vaults.push({ workspace_id, vault_id, name, created_at_ms, updated_at_ms });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("FROM vaults WHERE workspace_id = $1 AND vault_id = $2")) {
      const rows = memDb.vaults.filter((v) => v.workspace_id === params[0] && v.vault_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM vaults WHERE workspace_id = $1")) {
      return { rows: memDb.vaults.filter((v) => v.workspace_id === params[0]), rowCount: memDb.vaults.length };
    }
    if (s.startsWith("INSERT INTO credentials")) {
      const [workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms] = params;
      const idx = memDb.credentials.findIndex(
        (c) => c.workspace_id === workspace_id && c.vault_id === vault_id && c.credential_id === credential_id,
      );
      const rec = { workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms };
      if (idx >= 0) memDb.credentials[idx] = rec;
      else memDb.credentials.push(rec);
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("FROM credentials WHERE workspace_id = $1 AND vault_id = $2 AND credential_id = $3")) {
      const rows = memDb.credentials.filter(
        (c) => c.workspace_id === params[0] && c.vault_id === params[1] && c.credential_id === params[2],
      );
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM credentials WHERE workspace_id = $1 AND vault_id = $2")) {
      const rows = memDb.credentials.filter((c) => c.workspace_id === params[0] && c.vault_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("DELETE FROM credentials")) {
      const before = memDb.credentials.length;
      memDb.credentials = memDb.credentials.filter(
        (c) => !(c.workspace_id === params[0] && c.vault_id === params[1] && c.credential_id === params[2]),
      );
      return { rows: [], rowCount: before - memDb.credentials.length };
    }
    if (s.startsWith("INSERT INTO skills")) {
      const [workspace_id, skill_id, name, created_at_ms, updated_at_ms] = params;
      memDb.skills.push({ workspace_id, skill_id, name, latest_version: 1, created_at_ms, updated_at_ms });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE skills SET")) {
      const [workspace_id, skill_id, name, nextVer, updated_at_ms, curVer] = params;
      const item = memDb.skills.find(
        (k) => k.workspace_id === workspace_id && k.skill_id === skill_id && k.latest_version === curVer,
      );
      if (!item) return { rows: [], rowCount: 0 };
      item.name = name;
      item.latest_version = nextVer;
      item.updated_at_ms = updated_at_ms;
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("FROM skills WHERE workspace_id = $1 AND skill_id = $2")) {
      const rows = memDb.skills.filter((k) => k.workspace_id === params[0] && k.skill_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM skills WHERE workspace_id = $1")) {
      return { rows: memDb.skills, rowCount: memDb.skills.length };
    }
    if (s.startsWith("INSERT INTO skill_versions")) {
      const [workspace_id, skill_id, version, blob_key, sha256, created_at_ms] = params;
      memDb.skill_versions.push({ workspace_id, skill_id, version, blob_key, sha256, created_at_ms });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("FROM skill_versions")) {
      const rows = memDb.skill_versions
        .filter((v) => v.workspace_id === params[0] && v.skill_id === params[1])
        .sort((a, b) => b.version - a.version);
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("INSERT INTO files")) {
      const [workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms] = params;
      memDb.files.push({ workspace_id, file_id, filename, mime_type, size_bytes, blob_key, sha256, created_at_ms });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("FROM files WHERE workspace_id = $1 AND file_id = $2")) {
      const rows = memDb.files.filter((f) => f.workspace_id === params[0] && f.file_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM files WHERE workspace_id = $1")) {
      return { rows: memDb.files, rowCount: memDb.files.length };
    }
    if (s.startsWith("INSERT INTO memory_stores")) {
      const [workspace_id, store_id, name, description, created_at_ms, updated_at_ms] = params;
      memDb.memory_stores.push({ workspace_id, store_id, name, description, created_at_ms, updated_at_ms });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("FROM memory_stores WHERE workspace_id = $1 AND store_id = $2")) {
      const rows = memDb.memory_stores.filter((m) => m.workspace_id === params[0] && m.store_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM memory_stores WHERE workspace_id = $1")) {
      return { rows: memDb.memory_stores, rowCount: memDb.memory_stores.length };
    }
    if (s.startsWith("INSERT INTO memories")) {
      const [workspace_id, store_id, memory_id, path, content_sha256, size_bytes, updated_at_ms] = params;
      memDb.memories.push({ workspace_id, store_id, memory_id, path, content_sha256, size_bytes, version: 1, updated_at_ms });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE memories SET")) {
      const [workspace_id, store_id, memory_id, content_sha256, size_bytes, nextVer, updated_at_ms, curVer] = params;
      const m = memDb.memories.find(
        (x) => x.workspace_id === workspace_id && x.store_id === store_id && x.memory_id === memory_id && x.version === curVer,
      );
      if (!m) return { rows: [], rowCount: 0 };
      m.content_sha256 = content_sha256;
      m.size_bytes = size_bytes;
      m.version = nextVer;
      m.updated_at_ms = updated_at_ms;
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("FROM memories WHERE workspace_id = $1 AND store_id = $2 AND path = $3")) {
      const rows = memDb.memories.filter(
        (m) => m.workspace_id === params[0] && m.store_id === params[1] && m.path === params[2],
      );
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM memories WHERE workspace_id = $1 AND store_id = $2")) {
      const rows = memDb.memories.filter((m) => m.workspace_id === params[0] && m.store_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("INSERT INTO memory_versions")) {
      const [workspace_id, store_id, memory_id, version_id, version, content_sha256, inline_content, created_at_ms] = params;
      memDb.memory_versions.push({
        workspace_id,
        store_id,
        memory_id,
        version_id,
        version,
        content_sha256,
        inline_content,
        redacted_at_ms: null,
        created_at_ms,
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE memory_versions SET content_sha256 = NULL")) {
      const [workspace_id, store_id, version_id, nowMs] = params;
      const v = memDb.memory_versions.find(
        (x) => x.workspace_id === workspace_id && x.store_id === store_id && x.version_id === version_id,
      );
      if (!v) return { rows: [], rowCount: 0 };
      v.content_sha256 = null;
      v.inline_content = null;
      v.redacted_at_ms = v.redacted_at_ms ?? nowMs;
      return { rows: [v], rowCount: 1 };
    }
    if (s.includes("FROM memory_versions WHERE workspace_id = $1 AND store_id = $2 AND memory_id = $3")) {
      const rows = memDb.memory_versions
        .filter((v) => v.workspace_id === params[0] && v.store_id === params[1] && v.memory_id === params[2])
        .sort((a, b) => b.version - a.version);
      return { rows, rowCount: rows.length };
    }
    if (s.includes("FROM usage_events")) {
      return { rows: memDb.usage_events, rowCount: memDb.usage_events.length };
    }
    return { rows: [], rowCount: 0 };
  };
  const crudPool = {
    connect: async () => ({ query: crudQuery, release: () => {} }),
    query: crudQuery,
  };
  const crudOpts = { env: { OPENMA_VAULT_KEK: "test-kek-32b" }, pool: crudPool, blobPort: memBlobs };
  const jsonHeaders = { ...authHeaders, "content-type": "application/json" };

  // Vault + zero-leak credential CRUD
  const vRes = await handleRequest(
    new Request("https://local.test/v1/vaults", { method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Prod Vault" }) }),
    crudOpts,
  );
  assert.equal(vRes.status, 201);
  const vRec = await vRes.json();
  const cRes = await handleRequest(
    new Request(`https://local.test/v1/vaults/${vRec.vault_id}/credentials`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ kind: "bearer", display_name: "GitHub PAT", secret: { token: "ghp_super_secret" } }),
    }),
    crudOpts,
  );
  assert.equal(cRes.status, 201);
  const cRec = await cRes.json();
  assert.equal(cRec.secret, undefined, "credential response must NEVER echo plaintext secret");
  assert.equal(cRec.ciphertext, undefined, "credential response must NEVER echo ciphertext");
  assert.ok(memDb.credentials[0].ciphertext.startsWith("v1:"), "stored credential must be AES-256-GCM sealed");
  const cDelRes = await handleRequest(
    new Request(`https://local.test/v1/vaults/${vRec.vault_id}/credentials/${cRec.credential_id}`, {
      method: "DELETE",
      headers: authHeaders,
    }),
    crudOpts,
  );
  assert.equal(cDelRes.status, 200);
  assert.equal((await cDelRes.json()).deleted, true);

  // Memory Store + CAS v1 -> v2 + stale CAS 409 + Redaction
  const msRes = await handleRequest(
    new Request("https://local.test/v1/memory-stores", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "Runbooks", description: "Ops priors" }),
    }),
    crudOpts,
  );
  assert.equal(msRes.status, 201);
  const msRec = await msRes.json();
  const m1Res = await handleRequest(
    new Request(`https://local.test/v1/memory-stores/${msRec.store_id}/memories`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "/ops/deploy.md", content: "step 1" }),
    }),
    crudOpts,
  );
  assert.equal(m1Res.status, 201);
  const m1 = await m1Res.json();
  assert.equal(m1.memory.path, "ops/deploy.md");
  const staleCasRes = await handleRequest(
    new Request(`https://local.test/v1/memory-stores/${msRec.store_id}/memories`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "ops/deploy.md", content: "stale", expected_version: 99 }),
    }),
    crudOpts,
  );
  assert.equal(staleCasRes.status, 409);
  const m2Res = await handleRequest(
    new Request(`https://local.test/v1/memory-stores/${msRec.store_id}/memories`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "ops/deploy.md", content: "step 2", expected_version: 1 }),
    }),
    crudOpts,
  );
  assert.equal(m2Res.status, 200);
  const m2 = await m2Res.json();
  assert.equal(m2.memory.version, 2);
  const redRes = await handleRequest(
    new Request(`https://local.test/v1/memory-stores/${msRec.store_id}/versions/${m2.version.version_id}/redact`, {
      method: "POST",
      headers: authHeaders,
    }),
    crudOpts,
  );
  assert.equal(redRes.status, 200);
  const redRec = await redRes.json();
  assert.equal(redRec.inline_content, null);
  assert.equal(redRec.content_sha256, null);
  assert.ok(redRec.redacted_at_ms > 0);

  // Skill v1 -> v2 + versions list
  const sk1Res = await handleRequest(
    new Request("https://local.test/v1/skills", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ skill_id: "sk_deploy", name: "Deploy", content: "# v1" }),
    }),
    crudOpts,
  );
  assert.equal(sk1Res.status, 201);
  const sk2Res = await handleRequest(
    new Request("https://local.test/v1/skills", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ skill_id: "sk_deploy", name: "Deploy v2", content: "# v2" }),
    }),
    crudOpts,
  );
  assert.equal(sk2Res.status, 200);
  assert.equal((await sk2Res.json()).skill.latest_version, 2);
  const skVers = await (
    await handleRequest(new Request("https://local.test/v1/skills/sk_deploy/versions", { headers: authHeaders }), crudOpts)
  ).json();
  assert.equal(skVers.data.length, 2);

  // File upload + BlobPort content preview
  const fRes = await handleRequest(
    new Request("https://local.test/v1/files", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ filename: "hello.txt", mime_type: "text/plain", content: "Hello Blob!" }),
    }),
    crudOpts,
  );
  assert.equal(fRes.status, 201);
  const fRec = await fRes.json();
  const fPreview = await (
    await handleRequest(
      new Request(`https://local.test/v1/files/${fRec.file_id}?include_content=true`, { headers: authHeaders }),
      crudOpts,
    )
  ).json();
  assert.equal(fPreview.content, "Hello Blob!");

  // Usage totals
  const uJson = await (
    await handleRequest(new Request("https://local.test/v1/usage", { headers: authHeaders }), crudOpts)
  ).json();
  assert.equal(uJson.totals.events_count, 1);
  assert.equal(uJson.totals.input_tokens, 150);
  assert.equal(uJson.totals.cost_picodollars, 1_200_000_000);

  // 11. Verify Optional Northbound OSS-First Zstd Claim-Check (compact Southbound DB + lossless hydration + optional null fallback)
  const ccBlobs = createMemoryBlobPort();
  const hugeToolOutput = "Northbound OSS-First Claim-Check huge tool output line\n".repeat(350);
  const ccInputs = [
    {
      event_id: "ev_cc_1",
      event_type: "user.custom_tool_result",
      payload: { call_id: "c_big_vercel", tool_name: "read_file", output: hugeToolOutput },
    },
    {
      event_id: "ev_cc_2",
      event_type: "session.compaction",
      payload: { summary: "x".repeat(12_000), checkpoint: { cumulative_spent_steps: 2 } },
    },
  ];
  const { events: ccCompact, externalizedCount } = await externalizeEventPayloads({
    blobPort: ccBlobs,
    workspaceId: "default",
    sessionId: "sess_cc",
    threadId: "main",
    events: ccInputs,
    thresholdBytes: 1024,
    dispatchWasm,
  });
  assert.equal(externalizedCount, 1, "only data event externalizes; session.compaction stays inline");
  assert.equal(ccCompact[0].payload.externalized, true);
  assert.equal(ccCompact[0].payload.call_id, "c_big_vercel");
  assert.ok(ccCompact[0].payload.blob_ref.key.endsWith(".json.zst"));
  assert.ok(
    ccCompact[0].payload.blob_ref.size_bytes * 5 < ccCompact[0].payload.blob_ref.uncompressed_size_bytes,
  );
  assert.equal(ccCompact[1].payload.externalized, undefined, "control-plane compaction never externalizes");
  const { events: ccHydrated, hydratedCount } = await hydrateEventPayloads({
    blobPort: ccBlobs,
    events: ccCompact,
    zstdCodec: wasmCodec, // prove Rust WASM decodes Node-compressed Claim-Check blob!
  });
  assert.equal(hydratedCount, 1);
  assert.equal(ccHydrated[0].payload.output, hugeToolOutput);

  // Optional OSS disabled (`blobPort: null`): zero errors, payload stays untouched inline
  const { events: ccInline, externalizedCount: ccDisabledCnt } = await externalizeEventPayloads({
    blobPort: null,
    workspaceId: "default",
    sessionId: "sess_cc",
    threadId: "main",
    events: ccInputs,
    thresholdBytes: 1024,
  });
  assert.equal(ccDisabledCnt, 0);
  assert.equal(ccInline[0].payload.output, hugeToolOutput);

  // 12. Verify CMA v1 Parity on Vercel (Models, Environments + BuildKit/Snapshot Plan Layers,
  //     Agent Update/Versions/Archive, Session Resources + ATIF-v1.6 Trajectory over Ring 1 WASM)
  const modelsRes = await handleRequest(
    new Request("https://local.test/v1/models?limit=2", { headers: authHeaders }),
    crudOpts,
  );
  assert.equal(modelsRes.status, 200);
  const modelsJson = await modelsRes.json();
  assert.equal(modelsJson.data.length, 2);
  const modelOne = await handleRequest(
    new Request(`https://local.test/v1/models/${modelsJson.data[0].id}`, { headers: authHeaders }),
    crudOpts,
  );
  assert.equal(modelOne.status, 200);
  assert.equal((await modelOne.json()).type, "model");

  const envCreateRes = await handleRequest(
    new Request("https://local.test/v1/environments", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        name: "Vercel Dev Env",
        prep_strategy: "build_kit_first",
        config: { type: "cloud", packages: { apt: ["git"] } },
        _oma: { sandbox_image: "ubuntu:24.04" },
      }),
    }),
    crudOpts,
  );
  assert.equal(envCreateRes.status, 201);
  const envObj = await envCreateRes.json();
  const planBk = await (
    await handleRequest(
      new Request(`https://local.test/v1/environments/${envObj.id}/plan-layers`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          buildkit_available: true,
          github_repos: [
            {
              url: "https://tok:secret@github.com/openma-ai/open-managed-agents.git",
              resolved_commit_sha: "29ce6992",
              mount_path: "repo",
            },
          ],
        }),
      }),
      crudOpts,
    )
  ).json();
  assert.equal(planBk.effective_backend, "build_kit");
  assert.equal(planBk.layers.length, 3);
  assert.ok(!JSON.stringify(planBk).includes("tok:secret"));

  const planSnap = await (
    await handleRequest(
      new Request(`https://local.test/v1/environments/${envObj.id}/plan-layers`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          buildkit_available: false,
          github_repos: [
            {
              url: "https://github.com/openma-ai/open-managed-agents",
              resolved_commit_sha: "29ce6992",
              mount_path: "repo",
            },
          ],
        }),
      }),
      crudOpts,
    )
  ).json();
  assert.equal(planSnap.effective_backend, "snapshot");
  assert.equal(planSnap.top_layer_key, planBk.top_layer_key);

  // First-class `environment_build` entity on Vercel: Base -> Stacked GitHub Overlay -> Single-Flight Hit -> Invalidate
  const baseBuildRes = await handleRequest(
    new Request(`https://local.test/v1/environments/${envObj.id}/builds`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        buildkit_available: true,
        artifact_ref: "oci://vercel/base@sha256:111",
        secrets_scrubbed: true,
      }),
    }),
    crudOpts,
  );
  assert.equal(baseBuildRes.status, 201);
  const baseBuild = await baseBuildRes.json();
  assert.equal(baseBuild.type, "environment_build");
  assert.equal(baseBuild.status, "ready");

  const ghBuildRes = await handleRequest(
    new Request("https://local.test/v1/environment_builds", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        environment_id: envObj.id,
        buildkit_available: true,
        github_repos: [
          {
            url: "https://tok:secret@github.com/openma-ai/open-managed-agents.git",
            resolved_commit_sha: "29ce6992",
            mount_path: "repo",
          },
        ],
      }),
    }),
    crudOpts,
  );
  assert.equal(ghBuildRes.status, 201);
  const ghBuild = await ghBuildRes.json();
  assert.equal(ghBuild.parent_build_id, baseBuild.id);
  assert.ok(!JSON.stringify(ghBuild).includes("tok:secret"));

  // INV-S19: unscrubbed complete MUST reject with 400
  const badComplete = await handleRequest(
    new Request(`https://local.test/v1/environment_builds/${ghBuild.id}/complete`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ artifact_ref: "oci://vercel/gh@sha256:222", secrets_scrubbed: false }),
    }),
    crudOpts,
  );
  assert.equal(badComplete.status, 400);

  const okComplete = await handleRequest(
    new Request(`https://local.test/v1/environment_builds/${ghBuild.id}/complete`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ artifact_ref: "oci://vercel/gh@sha256:222", secrets_scrubbed: true }),
    }),
    crudOpts,
  );
  assert.equal(okComplete.status, 200);
  assert.equal((await okComplete.json()).status, "ready");

  // Single-Flight cache hit returns 200 with same build ID and cache_hits == 1
  const sfHitRes = await handleRequest(
    new Request(`https://local.test/v1/environments/${envObj.id}/builds`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        buildkit_available: true,
        github_repos: [
          {
            url: "https://github.com/openma-ai/open-managed-agents",
            resolved_commit_sha: "29ce6992",
            mount_path: "repo",
          },
        ],
      }),
    }),
    crudOpts,
  );
  assert.equal(sfHitRes.status, 200);
  const sfHit = await sfHitRes.json();
  assert.equal(sfHit.id, ghBuild.id);
  assert.equal(sfHit.single_flight_deduped, true);
  assert.equal(sfHit.cache_hits, 1);

  const invRes = await handleRequest(
    new Request(`https://local.test/v1/environment_builds/${ghBuild.id}/invalidate`, {
      method: "POST",
      headers: authHeaders,
    }),
    crudOpts,
  );
  assert.equal(invRes.status, 200);
  assert.equal((await invRes.json()).status, "gone");

  const envDel = await (
    await handleRequest(
      new Request(`https://local.test/v1/environments/${envObj.id}`, {
        method: "DELETE",
        headers: authHeaders,
      }),
      crudOpts,
    )
  ).json();
  assert.equal(envDel.deleted, true);

  const agtCreate = await (
    await handleRequest(
      new Request("https://local.test/v1/agents", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "Vercel Agent", provider: "anthropic", model: "claude-sonnet-4-6" }),
      }),
      crudOpts,
    )
  ).json();
  const agtUpd = await (
    await handleRequest(
      new Request(`https://local.test/v1/agents/${agtCreate.agent_id}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "Vercel Agent v2", model: "claude-opus-4-6" }),
      }),
      crudOpts,
    )
  ).json();
  assert.equal(agtUpd.version, 2);
  const agtVers = await (
    await handleRequest(
      new Request(`https://local.test/v1/agents/${agtCreate.agent_id}/versions`, { headers: authHeaders }),
      crudOpts,
    )
  ).json();
  assert.equal(agtVers.data.length, 2);

  const sessCreate = await (
    await handleRequest(
      new Request("https://local.test/v1/sessions", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ agent_id: agtCreate.agent_id }),
      }),
      crudOpts,
    )
  ).json();
  const resAdd = await handleRequest(
    new Request(`https://local.test/v1/sessions/${sessCreate.session_id}/resources`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        type: "github_repository",
        url: "https://u:p@github.com/openma-ai/open-managed-agents.git",
        mount_path: "repo",
      }),
    }),
    crudOpts,
  );
  assert.equal(resAdd.status, 201);
  assert.equal((await resAdd.json()).url, "https://github.com/openma-ai/open-managed-agents");

  memDb.session_threads.push({
    workspace_id: "default",
    session_id: sessCreate.session_id,
    thread_id: "main",
    applied_seq: 2,
    base_seq: 0,
    archived_seq: 0,
    archive_manifest_key: null,
  });
  memDb.session_events.push(
    {
      workspace_id: "default",
      session_id: sessCreate.session_id,
      thread_id: "main",
      thread_seq: 1,
      event_id: "ev_t1",
      event_type: "user.message",
      dedupe_key: null,
      payload_json: JSON.stringify({ text: "hello atif" }),
      created_at_ms: 1700000000000,
    },
    {
      workspace_id: "default",
      session_id: sessCreate.session_id,
      thread_id: "main",
      thread_seq: 2,
      event_id: "ev_t2",
      event_type: "agent.message",
      dedupe_key: null,
      payload_json: JSON.stringify({ text: "hi from wasm" }),
      created_at_ms: 1700000001000,
    },
  );
  const atifRes = await handleRequest(
    new Request(`https://local.test/v1/sessions/${sessCreate.session_id}/trajectory?format=atif`, {
      headers: authHeaders,
    }),
    crudOpts,
  );
  assert.equal(atifRes.status, 200);
  const atifJson = await atifRes.json();
  assert.equal(atifJson.schema_version, "ATIF-v1.6");
  assert.equal(atifJson.steps.length, 2);

  // 13. Wave 1 Governance (White-Box Pricing + Workspace Quota 402 budget_reached) & CMA workflow_runs
  const prSet = await handleRequest(
    new Request("https://local.test/v1/governance/pricing", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        overrides: {
          "anthropic:claude-sonnet-4-6": {
            input_per_token: 2_000_000,
            output_per_token: 10_000_000,
            cache_read_per_token: 200_000,
            cache_creation_per_token: 2_500_000,
          },
        },
      }),
    }),
    crudOpts,
  );
  assert.equal(prSet.status, 200);
  // Existing mock usage_events already spent 1_200_000_000 pd -> setting max_cost to 1_000_000_000 triggers 402 budget_reached!
  const qSet = await handleRequest(
    new Request("https://local.test/v1/governance/quota", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ max_cost_picodollars: 1_000_000_000 }),
    }),
    crudOpts,
  );
  assert.equal(qSet.status, 200);
  assert.equal((await qSet.json()).admission.code, "budget_reached");
  const overBudgetSess = await handleRequest(
    new Request("https://local.test/v1/sessions", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ agent_id: agtCreate.agent_id }),
    }),
    crudOpts,
  );
  assert.equal(overBudgetSess.status, 402);

  // Detached CMA workflow_run create -> complete -> ack (`INV-S20`)
  const wfRes = await handleRequest(
    new Request("https://local.test/v1/workflow_runs", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ workflow_id: "wf_vercel_ci", start_immediately: true }),
    }),
    crudOpts,
  );
  assert.equal(wfRes.status, 201);
  const wfObj = await wfRes.json();
  assert.equal(wfObj.status, "running");
  const wfComp = await (
    await handleRequest(
      new Request(`https://local.test/v1/workflow_runs/${wfObj.id}/complete`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ output: { ok: true } }),
      }),
      crudOpts,
    )
  ).json();
  assert.equal(wfComp.status, "completed");
  assert.equal(wfComp.result_unread, true);
  const wfAck = await (
    await handleRequest(
      new Request(`https://local.test/v1/workflow_runs/${wfObj.id}/ack`, {
        method: "POST",
        headers: authHeaders,
      }),
      crudOpts,
    )
  ).json();
  assert.equal(wfAck.result_unread, false);

  // Production multi-shell auth parity: HS256 JWT Bearer + HttpOnly Cookie + TrustedProxy HMAC + `/v1/auth/session`
  const { createHmac } = await import("node:crypto");
  const signHs256 = (secret, claims) => {
    const b64u = (v) =>
      Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
    const head = b64u({ alg: "HS256", typ: "JWT" });
    const body = b64u(claims);
    const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
    return `${head}.${body}.${sig}`;
  };
  const jwtSecret = "vercel-jwt-test-secret";
  const proxySecret = "vercel-bff-proxy-secret";
  const authEnvOpts = {
    ...crudOpts,
    env: {
      ...crudOpts.env,
      OPENMA_AUTH_JWT_SECRET: jwtSecret,
      OPENMA_AUTH_JWT_ISSUER: "https://sso.openma.ai",
      OPENMA_AUTH_JWT_AUDIENCE: "openma-console",
      OPENMA_AUTH_PROXY_SECRET: proxySecret,
    },
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const validJwt = signHs256(jwtSecret, {
    sub: "oidc_vercel_user",
    iss: "https://sso.openma.ai",
    aud: "openma-console",
    org_id: "ws_oidc_vercel",
    exp: nowSec + 300,
  });
  const jwtSessRes = await handleRequest(
    new Request("https://local.test/v1/auth/session", {
      headers: { authorization: `Bearer ${validJwt}` },
    }),
    authEnvOpts,
  );
  assert.equal(jwtSessRes.status, 200);
  const jwtSess = await jwtSessRes.json();
  assert.equal(jwtSess.authenticated, true);
  assert.equal(jwtSess.subject_id, "oidc_vercel_user");
  assert.equal(jwtSess.workspace_id, "ws_oidc_vercel");

  const cookieSessRes = await handleRequest(
    new Request("https://local.test/v1/auth/session", {
      headers: { cookie: `openma_session=${validJwt}` },
    }),
    authEnvOpts,
  );
  assert.equal(cookieSessRes.status, 200);

  const expiredJwt = signHs256(jwtSecret, {
    sub: "oidc_old",
    iss: "https://sso.openma.ai",
    aud: "openma-console",
    exp: nowSec - 300,
  });
  const expiredRes = await handleRequest(
    new Request("https://local.test/v1/auth/session", {
      headers: { authorization: `Bearer ${expiredJwt}` },
    }),
    authEnvOpts,
  );
  assert.equal(expiredRes.status, 401);

  const proxyExp = nowSec + 120;
  const proxySig = createHmac("sha256", proxySecret)
    .update(`bff_user|ws_bff|${proxyExp}|*`)
    .digest("hex");
  const proxySessRes = await handleRequest(
    new Request("https://local.test/v1/auth/session", {
      headers: {
        "x-openma-proxy-subject": "bff_user",
        "x-openma-proxy-workspace": "ws_bff",
        "x-openma-proxy-exp": String(proxyExp),
        "x-openma-proxy-scopes": "*",
        "x-openma-proxy-signature": proxySig,
      },
    }),
    authEnvOpts,
  );
  assert.equal(proxySessRes.status, 200);
  const proxySess = await proxySessRes.json();
  assert.equal(proxySess.subject_id, "bff_user");
  assert.equal(proxySess.workspace_id, "ws_bff");

  console.log(
    `OK local Vercel shell verified | ddl_stmts=${ddl.parsed.result.statements.length} | wasm_avg=${bench.avg_dispatch_ms}ms | p95=${bench.p95_dispatch_ms}ms | mem=${(bench.wasm_memory_bytes / 1024 / 1024).toFixed(2)} MiB | llm_codec_ms=${antTurn.wasm_codec_ms}ms | http_port_peak=${peak} | blob_tiering=ok | oss_first_claim_check=ok | kernel_crud=ok | cma_v1_parity=ok | gov_and_workflows=ok | auth_shells=ok`,
  );
}

main().catch((err) => {
  console.error("LOCAL VERCEL TEST FAILED:", err);
  process.exit(1);
});
