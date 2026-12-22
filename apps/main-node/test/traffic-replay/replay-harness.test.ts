import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  CASSETTE_SCHEMA_VERSION,
  CassetteRedactionError,
  CassetteValidationError,
  DEFAULT_CASSETTE_DIR,
  REDACTED_VALUE,
  ReplayAssertionError,
  assertNoLeakedSecrets,
  cassetteCategorySchema,
  createLlmReplayFetch,
  createRecordingFetch,
  findLeakedSecrets,
  isLlmRecordingEnabled,
  listCassetteCaseIds,
  loadAllCassettes,
  loadCassette,
  loadCassetteFromFile,
  parseCassette,
  redactHeaders,
  redactString,
  redactUrl,
  redactValue,
  resolveLiveRecordingTarget,
  saveCassette,
  startLlmRecordingProxy,
  startLlmReplayServer,
  type LlmTrafficCassette,
} from "../helpers/llm-traffic-replay";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix = "oma-replay-unit-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function minimalCassette(
  overrides: Partial<LlmTrafficCassette> = {},
): LlmTrafficCassette {
  return {
    schemaVersion: CASSETTE_SCHEMA_VERSION,
    caseId: "unit-sample-case",
    category: "agents-run",
    description: "Minimal valid cassette for unit testing",
    protocol: "anthropic",
    metadata: {
      recordedModel: "claude-sonnet-4-5",
      recordedAt: "2026-12-20T00:00:00.000Z",
      source: "unit-test",
      redacted: true,
      tags: ["unit"],
    },
    turns: [
      {
        turn: 1,
        description: "Turn 1 simple SSE reply",
        request: {
          method: "POST",
          path: "/v1/messages",
          model: "claude-sonnet-4-5",
          stream: true,
          requiredHeaders: ["anthropic-version"],
          expectBodyContains: ["hello world"],
        },
        response: {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
          bodyType: "sse",
          events: [
            {
              event: "message_start",
              delayMs: 0,
              data: { type: "message_start", message: { id: "msg_1" } },
            },
            {
              event: "message_stop",
              delayMs: 2,
              data: { type: "message_stop" },
            },
          ],
        },
      },
    ],
    ...overrides,
  };
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("LLM traffic cassette schema & store", () => {
  it("validates every committed cassette in the repository and covers all 8 required categories", () => {
    const ids = listCassetteCaseIds(DEFAULT_CASSETTE_DIR);
    expect(ids.length).toBeGreaterThanOrEqual(8);

    const cassettes = loadAllCassettes(DEFAULT_CASSETTE_DIR);
    expect(cassettes).toHaveLength(ids.length);

    const coveredCategories = new Set(cassettes.map((c) => c.category));
    for (const requiredCategory of cassetteCategorySchema.options) {
      expect(
        coveredCategories.has(requiredCategory),
        `Missing committed cassette for required category "${requiredCategory}"`,
      ).toBe(true);
    }

    const protocols = new Set(cassettes.map((c) => c.protocol));
    expect(protocols.has("anthropic")).toBe(true);
    expect(protocols.has("openai")).toBe(true);

    for (const cassette of cassettes) {
      expect(() => assertNoLeakedSecrets(cassette, cassette.caseId)).not.toThrow();
    }
  });

  it("rejects invalid schema versions, non-contiguous turn numbers, empty turns, and unknown fields", () => {
    const valid = minimalCassette();
    expect(() => parseCassette({ ...valid, schemaVersion: "2.0" })).toThrow(CassetteValidationError);
    expect(() => parseCassette({ ...valid, turns: [] })).toThrow(CassetteValidationError);
    expect(() =>
      parseCassette({
        ...valid,
        turns: [{ ...valid.turns[0]!, turn: 2 }],
      }),
    ).toThrow(/strictly contiguous/i);
    expect(() =>
      parseCassette({
        ...valid,
        unexpectedExtraField: true,
      }),
    ).toThrow(CassetteValidationError);
  });

  it("fails loudly when cassette filename disagrees with caseId or file contains unredacted credentials", () => {
    const dir = makeTempDir();
    const cassette = minimalCassette({ caseId: "actual-case-id" });
    const wrongPath = join(dir, "wrong-name.cassette.json");
    writeFileSync(wrongPath, JSON.stringify(cassette), "utf8");
    expect(() => loadCassetteFromFile(wrongPath)).toThrow(/filename mismatch/i);

    const leakedPath = join(dir, "leaked-case.cassette.json");
    const leaked = minimalCassette({
      caseId: "leaked-case",
      turns: [
        {
          ...cassette.turns[0]!,
          request: {
            ...cassette.turns[0]!.request,
            recordedHeaders: {
              "x-api-key": "sk-ant-api03-SUPERSECRETKEY1234567890",
            },
          },
        },
      ],
    });
    writeFileSync(leakedPath, JSON.stringify(leaked), "utf8");
    expect(() => loadCassette("leaked-case", dir)).toThrow(CassetteRedactionError);
  });
});

describe("LLM traffic credential redactor", () => {
  it("redacts sensitive headers, cookies, proxy/sandbox tokens, and embedded credentials while preserving safe protocol metadata", () => {
    const scrubbedHeaders = redactHeaders(
      {
        "x-api-key": "sk-ant-api03-real-secret-key-9999",
        Authorization: "Bearer sk-proj-real-openai-secret-token-12345",
        Cookie: "session=secret-cookie-value",
        "Set-Cookie": "sid=another-secret; HttpOnly",
        "x-oma-sandbox-token": "oma_sbx_live_token_abcdef123456",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "managed-agents-2026-04-01",
        "x-ratelimit-remaining-requests": "42",
        "content-type": "application/json",
      },
      { dropVolatileHeaders: true },
    );

    expect(scrubbedHeaders["x-api-key"]).toBe(REDACTED_VALUE);
    expect(scrubbedHeaders["authorization"]).toBe(REDACTED_VALUE);
    expect(scrubbedHeaders["cookie"]).toBe(REDACTED_VALUE);
    expect(scrubbedHeaders["set-cookie"]).toBe(REDACTED_VALUE);
    expect(scrubbedHeaders["x-oma-sandbox-token"]).toBe(REDACTED_VALUE);
    expect(scrubbedHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(scrubbedHeaders["anthropic-beta"]).toBe("managed-agents-2026-04-01");
    expect(scrubbedHeaders["x-ratelimit-remaining-requests"]).toBe("42");

    const scrubbedText = redactString(
      "token=oma_sbx_abc123456789 key=sk-ant-secret12345678 auth=Bearer supersecrettoken999 custom=MY_PRIVATE_SECRET_VALUE",
      ["MY_PRIVATE_SECRET_VALUE"],
    );
    expect(scrubbedText).not.toContain("oma_sbx_abc123456789");
    expect(scrubbedText).not.toContain("sk-ant-secret12345678");
    expect(scrubbedText).not.toContain("supersecrettoken999");
    expect(scrubbedText).not.toContain("MY_PRIVATE_SECRET_VALUE");

    const scrubbedUrl = redactUrl("https://user:pass@api.example.com/v1/messages?api_key=secret123&beta=true");
    expect(scrubbedUrl).not.toContain("pass");
    expect(scrubbedUrl).not.toContain("secret123");
    expect(scrubbedUrl).toContain("beta=true");

    const nested = redactValue({
      token: "custom-secret-val",
      nested: { bearer: "Bearer abcdefgh12345678" },
    });
    expect(nested.token).toBe(REDACTED_VALUE);
    expect(nested.nested.bearer).toBe(REDACTED_VALUE);
    expect(findLeakedSecrets(nested)).toEqual([]);
  });
});

describe("LLM traffic replay server & fetch interceptor", () => {
  it("answers model-card capability probes without consuming cassette turns and enforces strict request assertions", async () => {
    const server = await startLlmReplayServer(minimalCassette(), { timingMode: "instant" });
    cleanups.push(() => server.close());

    // Capability probe should succeed without consuming Turn 1.
    const probeRes = await fetch(`${server.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        max_tokens: 1,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(probeRes.status).toBe(200);
    expect(server.probeCount).toBe(1);
    expect(server.consumedTurns).toBe(0);

    // Matching Turn 1 succeeds and emits SSE frames.
    const turn1Res = await fetch(`${server.baseUrl}/v1/messages?beta=true`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        stream: true,
        messages: [{ role: "user", content: "hello world" }],
      }),
    });
    expect(turn1Res.status).toBe(200);
    const sseText = await turn1Res.text();
    expect(sseText).toContain("event: message_start");
    expect(sseText).toContain("event: message_stop");
    expect(() => server.assertAllTurnsConsumed()).not.toThrow();

    // Extra unexpected request after exhaustion must fail loudly (never fabricate fallback).
    const overflowRes = await fetch(`${server.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        stream: true,
        messages: [{ role: "user", content: "unexpected second turn" }],
      }),
    });
    expect(overflowRes.status).toBe(500);
    const overflowJson = (await overflowRes.json()) as { error?: { type?: string; message?: string } };
    expect(overflowJson.error?.type).toBe("replay_exhausted_error");
    expect(() => server.assertNoErrors()).toThrow(ReplayAssertionError);
  });

  it("reports clean diagnostic diffs on mismatched model, path, header, or body substring", async () => {
    const server = await startLlmReplayServer(minimalCassette(), { timingMode: "instant" });
    cleanups.push(() => server.close());

    const res = await fetch(`${server.baseUrl}/v1/wrong-path`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-wrong-model",
        stream: false,
        messages: [{ role: "user", content: "unrelated prompt" }],
      }),
    });
    expect(res.status).toBe(500);
    expect(server.errors).toHaveLength(1);
    const error = server.errors[0]!;
    expect(error).toBeInstanceOf(ReplayAssertionError);
    expect(error.message).toContain("unit-sample-case");
    expect(error.message).toContain("turn #1");
    expect(error.message).toContain("path: expected /v1/messages, got /v1/wrong-path");
    expect(error.message).toContain('model: expected "claude-sonnet-4-5"');
    expect(error.message).toContain('required header "anthropic-version" missing');
    expect(error.message).toContain('missing expected substring "hello world"');
  });

  it("honors chunk timing fidelity in recorded mode and fails closed on disallowed origins in fetch interceptor", async () => {
    const timedCassette = minimalCassette({
      caseId: "timed-sse-check",
      turns: [
        {
          ...minimalCassette().turns[0]!,
          response: {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
            bodyType: "sse",
            events: [
              { event: "message_start", delayMs: 25, data: { type: "message_start" } },
              { event: "message_stop", delayMs: 25, data: { type: "message_stop" } },
            ],
          },
        },
      ],
    });

    const handle = createLlmReplayFetch(timedCassette, {
      timingMode: "recorded",
      allowedOrigins: ["https://api.anthropic.com"],
    });

    // Fail-closed on unexpected external origin.
    await expect(
      handle.fetch("https://evil.example.com/v1/messages", { method: "POST" }),
    ).rejects.toThrow(/fail-closed/i);

    const started = Date.now();
    const res = await handle.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        stream: true,
        messages: [{ role: "user", content: "hello world" }],
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    const elapsedMs = Date.now() - started;
    expect(body).toContain("event: message_start");
    expect(body).toContain("event: message_stop");
    expect(elapsedMs).toBeGreaterThanOrEqual(35);
    handle.assertAllTurnsConsumed();
  });

  it("supports hang timeout abort and truncated SSE streams cleanly", async () => {
    const hangCassette = minimalCassette({
      caseId: "hang-and-truncate",
      turns: [
        {
          turn: 1,
          description: "Simulated hang aborted by client signal",
          request: { method: "POST", path: "/v1/messages" },
          response: { status: 504, headers: {}, bodyType: "hang", hangMs: 5000, afterHangStatus: 504 },
        },
        {
          turn: 2,
          description: "Truncated SSE stream with rawSuffix",
          request: { method: "POST", path: "/v1/messages" },
          response: {
            status: 200,
            headers: { "content-type": "text/event-stream" },
            bodyType: "sse",
            events: [{ event: "message_start", delayMs: 0, data: { type: "message_start" } }],
            rawSuffix: "event: content_block_delta\ndata: {\"truncated\":",
          },
        },
      ],
    });

    const handle = createLlmReplayFetch(hangCassette, { timingMode: "instant" });
    await expect(
      handle.fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: AbortSignal.timeout(40),
        body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true }),
      }),
    ).rejects.toThrow();

    const truncatedRes = await handle.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true }),
    });
    const truncatedText = await truncatedRes.text();
    expect(truncatedText).toContain('data: {"truncated":');
    handle.assertAllTurnsConsumed();
  });
});

describe("LLM live traffic recorder + redactor round-trip", () => {
  it("detects OMA_RECORD_LLM_TRAFFIC=1 explicitly, stays disabled by default, and validates live recording targets", () => {
    expect(isLlmRecordingEnabled({})).toBe(false);
    expect(isLlmRecordingEnabled({ OMA_RECORD_LLM_TRAFFIC: "0" })).toBe(false);
    expect(isLlmRecordingEnabled({ OMA_RECORD_LLM_TRAFFIC: "1" })).toBe(true);

    expect(() => resolveLiveRecordingTarget("anthropic", {})).toThrow(/disabled/i);
    expect(() =>
      resolveLiveRecordingTarget("anthropic", { OMA_RECORD_LLM_TRAFFIC: "1" }),
    ).toThrow(/ANTHROPIC_API_KEY/);
    expect(() =>
      resolveLiveRecordingTarget("openai", { OMA_RECORD_LLM_TRAFFIC: "1" }),
    ).toThrow(/OPENAI_API_KEY/);

    expect(
      resolveLiveRecordingTarget("anthropic", {
        OMA_RECORD_LLM_TRAFFIC: "1",
        ANTHROPIC_API_KEY: "test-ant-key",
        ANTHROPIC_BASE_URL: "https://proxy.example.com/",
      }),
    ).toEqual({
      upstreamBaseUrl: "https://proxy.example.com",
      providerApiKey: "test-ant-key",
    });

    expect(
      resolveLiveRecordingTarget("openai", {
        OMA_RECORD_LLM_TRAFFIC: "1",
        OPENAI_API_KEY: "test-oai-key",
      }),
    ).toEqual({
      upstreamBaseUrl: "https://api.openai.com",
      providerApiKey: "test-oai-key",
    });
  });

  it("records live HTTP SSE traffic through proxy, strictly redacts credentials, saves cassette, and replays it back cleanly", async () => {
    // 1. Local mock "real upstream" returning realistic SSE + sensitive response headers.
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model?: string;
        stream?: boolean;
      };
      expect(req.headers["x-api-key"]).toBe("sk-ant-api03-LIVE-UPSTREAM-SECRET-0001");

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "set-cookie": "upstream_sid=super_secret_cookie_value; HttpOnly",
        "request-id": "req_live_capture_01",
      });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_live_01",
            type: "message",
            role: "assistant",
            model: parsed.model ?? "claude-sonnet-4-5",
            content: [],
            usage: { input_tokens: 42, output_tokens: 1 },
          },
        })}\n\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Captured response (scrubbed secret: sk-ant-api03-LEAKEDINBODY999)" },
        })}\n\n`,
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.closeAllConnections?.();
          upstream.close(() => resolve());
        }),
    );
    const upstreamPort = (upstream.address() as { port: number }).port;

    // 2. Start recording proxy pointing at upstream.
    const cassetteDir = makeTempDir("oma-recorded-cassettes-");
    const proxy = await startLlmRecordingProxy({
      caseId: "recorded-roundtrip-demo",
      category: "agents-run",
      description: "Live recording proxy round-trip test",
      protocol: "anthropic",
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      cassetteDir,
      extraSecrets: ["EXTRA_OPERATOR_TOKEN_XYZ"],
    });
    cleanups.push(() => proxy.close());

    // 3. Send a real request with real-looking credentials through the proxy.
    const liveRes = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": "sk-ant-api03-LIVE-UPSTREAM-SECRET-0001",
        authorization: "Bearer sk-proj-SHOULD-BE-REDACTED-1234567890",
        cookie: "session_id=raw-session-cookie",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        stream: true,
        messages: [{ role: "user", content: "hello recorder" }],
      }),
    });
    expect(liveRes.status).toBe(200);
    const liveBody = await liveRes.text();
    expect(liveBody).toContain("Captured response");
    expect(proxy.recordedTurnCount).toBe(1);

    // 4. Persist cassette and assert zero credentials leaked to disk.
    const savedPath = proxy.save();
    const rawSavedText = readFileSync(savedPath, "utf8");
    expect(rawSavedText).not.toContain("sk-ant-api03-LIVE-UPSTREAM-SECRET-0001");
    expect(rawSavedText).not.toContain("sk-proj-SHOULD-BE-REDACTED-1234567890");
    expect(rawSavedText).not.toContain("raw-session-cookie");
    expect(rawSavedText).not.toContain("super_secret_cookie_value");
    expect(rawSavedText).not.toContain("sk-ant-api03-LEAKEDINBODY999");

    const loaded = loadCassette("recorded-roundtrip-demo", cassetteDir);
    expect(loaded.metadata.recordedModel).toBe("claude-sonnet-4-5");
    expect(loaded.turns[0]!.request.recordedHeaders?.["x-api-key"]).toBe(REDACTED_VALUE);
    expect(loaded.turns[0]!.request.recordedHeaders?.["authorization"]).toBe(REDACTED_VALUE);
    expect(loaded.turns[0]!.request.recordedHeaders?.["cookie"]).toBe(REDACTED_VALUE);
    expect(loaded.turns[0]!.response.headers["set-cookie"]).toBe(REDACTED_VALUE);

    // 5. Replay the recorded cassette back through startLlmReplayServer!
    const replay = await startLlmReplayServer(loaded, { timingMode: "instant" });
    cleanups.push(() => replay.close());

    const replayedRes = await fetch(`${replay.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": "dummy-replay-key",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        stream: true,
        messages: [{ role: "user", content: "hello recorder" }],
      }),
    });
    expect(replayedRes.status).toBe(200);
    const replayedText = await replayedRes.text();
    expect(replayedText).toContain("Captured response");
    expect(replayedText).toContain(REDACTED_VALUE);
    replay.assertAllTurnsConsumed();
  });

  it("captures and redacts traffic through createRecordingFetch for in-process fetch interception", async () => {
    const cassetteDir = makeTempDir("oma-recorded-fetch-");
    const recorder = createRecordingFetch({
      caseId: "recorded-fetch-demo",
      category: "openai-agents-compat",
      description: "In-process recording fetch test",
      protocol: "openai",
      cassetteDir,
      upstreamFetch: async () =>
        new Response(
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: { id: "resp_1", status: "completed" },
          })}\n\n`,
          {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "set-cookie": "oai_cookie=secret_value",
            },
          },
        ),
    });

    const res = await recorder.fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        authorization: "Bearer sk-proj-secret-openai-key-9876543210",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "gpt-4.1", stream: true, input: "ping" }),
    });
    expect(await res.text()).toContain("response.completed");
    expect(recorder.recordedTurnCount).toBe(1);

    const saved = saveCassette(recorder.buildCassette(), { directory: cassetteDir });
    const raw = readFileSync(saved, "utf8");
    expect(raw).not.toContain("sk-proj-secret-openai-key-9876543210");
    expect(raw).not.toContain("secret_value");
    expect(loadCassette("recorded-fetch-demo", cassetteDir).turns).toHaveLength(1);
  });
});
