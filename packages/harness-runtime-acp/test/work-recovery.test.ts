import { describe, expect, it, vi } from "vitest";
import type { ManagedAcpExecutionChannels } from "@open-managed-agents/shared/acp-execution-channels-rpc";
import type { RecoverAcpContextResult } from "@open-managed-agents/agent-harness";
import {
  buildWorkRecoveryWarning,
  classifyCompactionPersistenceResponse,
  createWorkGatewayRecoverySummarizer,
  resolveWorkRecoveryBudget,
  wireCompactionBoundaryEvent,
} from "../src/work-recovery.js";
import { createWorkInputReader } from "../src/work-input-adapter.js";

function channels(overrides: Partial<ManagedAcpExecutionChannels["hostedInference"]> = {}): ManagedAcpExecutionChannels {
  return {
    mcpProxy: {
      gatewayBaseUrl: "https://gateway.test",
      sessionsToken: "oma_sbx_validtoken1234567890",
    },
    hostedInference: {
      gatewayBaseUrl: "https://gateway.test",
      sessionsToken: "oma_sbx_validtoken1234567890",
      model: {
        wireModel: "claude-sonnet-4-6",
        providerId: "anthropic",
        baseUrl: "https://api.anthropic.com",
        contextWindow: 120_000,
        maxTokens: 8_192,
      },
      ...overrides,
    },
  };
}

describe("resolveWorkRecoveryBudget", () => {
  it("aligns budget with model card contextWindow/maxTokens, catalog fallback, agent max_tokens, and explicit caps", () => {
    const fromCard = resolveWorkRecoveryBudget({
      agent: { model: { id: "custom-model", max_tokens: 4_000 } },
      channels: channels({
        model: {
          wireModel: "custom-model",
          providerId: "anthropic",
          baseUrl: null,
          contextWindow: 100_000,
          maxTokens: 16_000,
        },
      }),
    });
    expect(fromCard.budgetTokens).toBeGreaterThan(50_000);
    expect(fromCard.budgetTokens).toBeLessThan(100_000);
    expect(fromCard.maxCharacters).toBeUndefined();

    // Falls back to pi-ai catalog when channels omit contextWindow/maxTokens
    const fromCatalog = resolveWorkRecoveryBudget({
      agent: { model: { id: "claude-sonnet-4-6" } },
      channels: null,
    });
    expect(fromCatalog.budgetTokens).toBeGreaterThan(50_000);

    // Falls back to unknown-model defaults when neither card nor catalog matches
    const unknown = resolveWorkRecoveryBudget({
      agent: { model: { id: "totally-unknown-model-xyz" } },
      channels: null,
      recovery: { maxTokens: 1_500, maxCharacters: 6_000 },
    });
    expect(unknown).toEqual({ budgetTokens: 1_500, maxCharacters: 6_000 });

    // Non-positive or non-finite explicit maxTokens is ignored
    const invalidOverride = resolveWorkRecoveryBudget({
      agent: { model: { id: "totally-unknown-model-xyz", max_tokens: -1 } },
      channels: channels({
        model: {
          wireModel: "totally-unknown-model-xyz",
          providerId: "openai",
          baseUrl: null,
        },
      }),
      recovery: { maxTokens: 0 },
    });
    expect(invalidOverride.budgetTokens).toBeGreaterThan(1_000);
  });
});

describe("createWorkGatewayRecoverySummarizer", () => {
  it("returns undefined when channels, token, wireModel, endpoint, proxy segment, or gateway URL are invalid", () => {
    const agent = { model: { id: "claude-sonnet-4-6" } };
    expect(createWorkGatewayRecoverySummarizer({ sessionId: "s", channels: null, agent })).toBeUndefined();
    expect(createWorkGatewayRecoverySummarizer({
      sessionId: "s",
      channels: channels({ sessionsToken: "not-a-sandbox-token" }),
      agent,
    })).toBeUndefined();
    expect(createWorkGatewayRecoverySummarizer({
      sessionId: "s",
      channels: channels({ model: { wireModel: "", providerId: "anthropic", baseUrl: null } }),
      agent,
    })).toBeUndefined();
    expect(createWorkGatewayRecoverySummarizer({
      sessionId: "s",
      channels: channels({
        model: {
          wireModel: "m",
          providerId: "unknown-provider",
          baseUrl: null,
          protocolEndpoints: [],
        },
      }),
      agent,
    })).toBeUndefined();
    expect(createWorkGatewayRecoverySummarizer({
      sessionId: "s",
      channels: channels({
        model: {
          wireModel: "m",
          providerId: "anthropic",
          baseUrl: null,
          protocolEndpoints: [{ protocol: "anthropic-messages", proxyPathSegment: "../escape", upstreamBaseUrl: "https://a.test" }],
        },
      }),
      agent,
    })).toBeUndefined();
    expect(createWorkGatewayRecoverySummarizer({
      sessionId: "s",
      channels: channels({ gatewayBaseUrl: "not-a-url" }),
      agent,
    })).toBeUndefined();
    expect(createWorkGatewayRecoverySummarizer({
      sessionId: "s",
      channels: channels({ gatewayBaseUrl: "ftp://user:pass@gateway.test" }),
      agent,
    })).toBeUndefined();
    expect(createWorkGatewayRecoverySummarizer({
      sessionId: "s",
      channels: channels({ gatewayBaseUrl: "https://user:pass@gateway.test" }),
      agent,
    })).toBeUndefined();
  });

  it("summarizes through anthropic-messages, openai-responses, and gemini gateway protocols and handles errors/aborts", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const agent = {
      model: { id: "claude-sonnet-4-6" },
      context_management: { edits: [{ type: "compact_20260112", instructions: "Preserve IDs" }] },
    };

    // 1. anthropic-messages
    const anthropicSummarizer = createWorkGatewayRecoverySummarizer({
      sessionId: "sess/1",
      channels: channels({
        model: {
          wireModel: "claude-sonnet-4-6",
          providerId: "anthropic",
          baseUrl: "https://api.anthropic.com",
          protocolEndpoints: [{ protocol: "anthropic-messages", proxyPathSegment: "ant", upstreamBaseUrl: "https://api.anthropic.com" }],
        },
      }),
      agent,
      metadata: { compaction_strategy: "opencode-style", compaction_max_summary_tokens: 700, compaction_summary_prompt: "Custom prompt" },
      fetch: vi.fn(async (raw, init) => {
        calls.push({ url: String(raw), body: JSON.parse(String(init?.body)) });
        return Response.json({
          content: [{ type: "text", text: "Anthropic summary text" }, { type: "other" }],
          usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 },
        });
      }),
    });
    const antResult = await anthropicSummarizer!({
      events: [],
      messages: [
        { role: "user", content: "string content", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "block content" }, { type: "thinking", thinking: "ignored" }], timestamp: 2 } as never,
      ],
      systemPrompt: "sys",
    });
    expect(antResult?.summary).toEqual([{ type: "text", text: "Anthropic summary text" }]);
    expect(calls[0]!.url).toBe("https://gateway.test/v1/oma/inference-proxy/sess%2F1/ant/v1/messages");

    // 2. openai-responses (with non-array / malformed output fallback too)
    const openaiSummarizer = createWorkGatewayRecoverySummarizer({
      sessionId: "sess_2",
      channels: channels({
        model: {
          wireModel: "gpt-5",
          providerId: "openai",
          baseUrl: "https://api.openai.com",
          protocolEndpoints: [{ protocol: "openai-responses", proxyPathSegment: "oai", upstreamBaseUrl: "https://api.openai.com" }],
        },
      }),
      agent,
      fetch: vi.fn(async (raw, init) => {
        calls.push({ url: String(raw), body: JSON.parse(String(init?.body)) });
        return Response.json({
          output: [
            { content: "not-an-array" },
            { content: [{ type: "output_text", text: "OpenAI summary text" }] },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 4 } },
        });
      }),
    });
    const oaiResult = await openaiSummarizer!({
      events: [],
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      systemPrompt: "sys",
    });
    expect(oaiResult?.summary).toEqual([{ type: "text", text: "OpenAI summary text" }]);
    expect(calls[1]!.url).toBe("https://gateway.test/v1/oma/inference-proxy/sess_2/oai/responses");

    // 3. gemini (plus empty payload returning null from policy)
    let geminiCall = 0;
    const geminiSummarizer = createWorkGatewayRecoverySummarizer({
      sessionId: "sess_3",
      channels: channels({
        model: {
          wireModel: "gemini-2.5-pro",
          providerId: "google",
          baseUrl: "https://generativelanguage.googleapis.com",
          protocolEndpoints: [{ protocol: "gemini", proxyPathSegment: "gem", upstreamBaseUrl: "https://generativelanguage.googleapis.com" }],
        },
      }),
      agent: { model: { id: "unknown-gem" } },
      fetch: vi.fn(async (raw) => {
        geminiCall += 1;
        calls.push({ url: String(raw), body: {} });
        if (geminiCall === 1) {
          return Response.json({
            candidates: [{ content: { parts: [{ text: "Gemini summary text" }] } }],
            usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 10, cachedContentTokenCount: 2 },
          });
        }
        return Response.json({ candidates: null });
      }),
    });
    const gemResult = await geminiSummarizer!({
      events: [],
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      systemPrompt: "",
    });
    expect(gemResult?.summary).toEqual([{ type: "text", text: "Gemini summary text" }]);
    expect(calls[2]!.url).toBe("https://gateway.test/v1/oma/inference-proxy/sess_3/gem/v1beta/models/gemini-2.5-pro:generateContent");
    // Empty text response -> policy returns null
    const gemEmpty = await geminiSummarizer!({
      events: [],
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      systemPrompt: "",
    });
    expect(gemEmpty).toBeNull();

    // 4. OpenAI empty output, Anthropic non-array content, HTTP 502, transport Error, non-Error transport, and abort
    const badAnthropic = createWorkGatewayRecoverySummarizer({
      sessionId: "sess_4",
      channels: channels({
        model: {
          wireModel: "unknown-model-id",
          providerId: "anthropic",
          baseUrl: null,
          protocolEndpoints: [{ protocol: "anthropic-messages", proxyPathSegment: "ant", upstreamBaseUrl: "https://a.test" }],
        },
      }),
      agent: { model: { id: "unknown-model-id" } },
      fetch: vi.fn(async () => Response.json({ content: "invalid", usage: { input_tokens: "bad" } })),
    });
    expect(await badAnthropic!({
      events: [],
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      systemPrompt: "",
    })).toBeNull();

    const badOpenai = createWorkGatewayRecoverySummarizer({
      sessionId: "sess_4b",
      channels: channels({
        model: {
          wireModel: "gpt-5",
          providerId: "openai",
          baseUrl: null,
          protocolEndpoints: [{ protocol: "openai-responses", proxyPathSegment: "oai", upstreamBaseUrl: "https://o.test" }],
        },
      }),
      agent: { model: { id: "gpt-5" } },
      fetch: vi.fn(async () => Response.json("not-an-object")),
    });
    expect(await badOpenai!({
      events: [],
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      systemPrompt: "",
    })).toBeNull();

    const httpError = createWorkGatewayRecoverySummarizer({
      sessionId: "sess_5",
      channels: channels(),
      agent,
      fetch: vi.fn(async () => new Response("bad gateway", { status: 502 })),
    });
    await expect(httpError!({
      events: [],
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      systemPrompt: "",
    })).rejects.toThrow("Compaction gateway HTTP 502");

    const transportErr = createWorkGatewayRecoverySummarizer({
      sessionId: "sess_6",
      channels: channels(),
      agent,
      fetch: vi.fn(async () => { throw new Error("ECONNRESET"); }),
    });
    await expect(transportErr!({
      events: [],
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      systemPrompt: "",
    })).rejects.toThrow("Compaction gateway transport failed: ECONNRESET");

    const transportStr = createWorkGatewayRecoverySummarizer({
      sessionId: "sess_7",
      channels: channels(),
      agent,
      fetch: vi.fn(async () => { throw "socket closed"; }),
    });
    await expect(transportStr!({
      events: [],
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      systemPrompt: "",
    })).rejects.toThrow("Compaction gateway transport failed: socket closed");

    const controller = new AbortController();
    const abortedFetch = createWorkGatewayRecoverySummarizer({
      sessionId: "sess_8",
      channels: channels(),
      agent,
      fetch: vi.fn(async () => {
        controller.abort(new Error("cancelled-by-caller"));
        throw new Error("fetch aborted");
      }),
    });
    await expect(abortedFetch!({
      events: [],
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      systemPrompt: "",
      abortSignal: controller.signal,
    })).rejects.toThrow("cancelled-by-caller");
  });
});

describe("wireCompactionBoundaryEvent, buildWorkRecoveryWarning, classifyCompactionPersistenceResponse, and work-input-adapter compaction fields", () => {
  it("formats compaction boundaries, warning details, and persistence classifications", async () => {
    const coverage = {
      session_thread_id: "sthr_primary",
      from_revision: 1,
      from_index: 0,
      through_revision: 3,
      through_index: 0,
      through_event_id: "evt_3",
      snapshot_revision: 4,
      snapshot_index: 0,
    };
    const wired = wireCompactionBoundaryEvent(
      {
        type: "agent.thread_context_compacted",
        session_thread_id: "sthr_primary",
        summary: [{ type: "text", text: "sum" }],
        original_message_count: 3,
        compacted_message_count: 1,
        pre_tokens: 900,
        trigger: "auto",
        coverage,
      },
      "sevt_comp_1",
      "2026-11-11T00:00:00.000Z",
    );
    expect(wired).toMatchObject({ id: "sevt_comp_1", type: "agent.thread_context_compacted", coverage });

    const baseResult = {
      prompt: "",
      envelope: {} as never,
      window: {} as never,
      compacted: false,
      persisted: false,
      exceedsLimit: false,
      stillExceedsLimit: false,
      estimatedTokens: 100,
      budgetTokens: 1_000,
      historyCharacters: 400,
    } satisfies RecoverAcpContextResult;

    expect(buildWorkRecoveryWarning("native-state-missing", baseResult, "w1", "2026-11-11T00:00:00.000Z")).toMatchObject({
      type: "session.warning",
      source: "acp_semantic_recovery",
      message: expect.stringContaining("continued from canonical OpenMA history"),
    });
    expect(buildWorkRecoveryWarning("native-state-stale", {
      ...baseResult, exceedsLimit: true, compacted: true, persisted: true, coverage,
    }, "w2", "2026-11-11T00:00:00.000Z")).toMatchObject({
      message: expect.stringContaining("was compacted"),
      details: expect.objectContaining({ compacted: true, persisted: true, coverage }),
    });
    expect(buildWorkRecoveryWarning("native-state-missing", {
      ...baseResult, exceedsLimit: true, compacted: true, stillExceedsLimit: true,
    }, "w3", "2026-11-11T00:00:00.000Z")).toMatchObject({
      message: expect.stringContaining("still exceeds the context budget"),
    });
    expect(buildWorkRecoveryWarning("native-state-missing", {
      ...baseResult, exceedsLimit: true, compacted: false, stillExceedsLimit: true, compactionError: "summarizer_unavailable",
    }, "w4", "2026-11-11T00:00:00.000Z")).toMatchObject({
      message: expect.stringContaining("compaction did not succeed"),
      details: expect.objectContaining({ compaction_error: "summarizer_unavailable" }),
    });

    expect(await classifyCompactionPersistenceResponse(new Response("", { status: 401 }), "e1")).toEqual({ status: "fenced", reason: "claim_lost" });
    expect(await classifyCompactionPersistenceResponse(new Response("", { status: 403 }), "e1")).toEqual({ status: "fenced", reason: "claim_lost" });
    expect(await classifyCompactionPersistenceResponse(Response.json({ reason: "compaction_interrupted" }, { status: 409 }), "e1")).toEqual({ status: "fenced", reason: "interrupted" });
    expect(await classifyCompactionPersistenceResponse(Response.json({ reason: "compaction_concurrent_input" }, { status: 409 }), "e1")).toEqual({ status: "fenced", reason: "concurrent_input" });
    expect(await classifyCompactionPersistenceResponse(Response.json({ reason: "compaction_stale_coverage" }, { status: 409 }), "e1")).toEqual({ status: "fenced", reason: "stale_coverage" });
    expect(await classifyCompactionPersistenceResponse(new Response("not-json", { status: 409 }), "e1")).toEqual({ status: "fenced", reason: "claim_lost" });
    expect(await classifyCompactionPersistenceResponse(new Response("err", { status: 500 }), "e1")).toEqual({ status: "failed", message: "HTTP 500" });
    expect(await classifyCompactionPersistenceResponse(new Response("not-json", { status: 200 }), "e1")).toEqual({ status: "failed", message: "Invalid durable compaction receipt" });
    expect(await classifyCompactionPersistenceResponse(Response.json({ data: [{ id: "wrong" }] }), "e1")).toEqual({ status: "failed", message: "Invalid durable compaction receipt" });
    expect(await classifyCompactionPersistenceResponse(Response.json({ data: [{ id: "e1" }] }), "e1")).toEqual({ status: "persisted" });
  });

  it("maps camelCase canonical compaction documents to snake_case wire events in work-input-adapter", async () => {
    const doc = JSON.stringify({
      id: "comp_wire",
      type: "agent.thread_context_compacted",
      processedAt: "2026-11-11T00:00:00.000Z",
      sessionThreadId: "sthr_primary",
      summary: [{ type: "text", text: "wire summary" }],
      originalMessageCount: 5,
      compactedMessageCount: 1,
      preTokens: 1500,
      trigger: "auto",
      replacedRange: { startSeq: 1, endSeq: 5 },
      coverage: {
        sessionThreadId: "sthr_primary",
        fromRevision: 1,
        fromIndex: 0,
        throughRevision: 3,
        throughIndex: 0,
        throughEventId: "evt_3",
        snapshotRevision: 4,
        snapshotIndex: 0,
      },
      source_position: { revision: 5, index: 0 },
    });
    const mcpDoc = JSON.stringify({
      id: "mcp_res_1",
      type: "agent.mcp_tool_result",
      processedAt: "2026-11-11T00:00:00.000Z",
      mcpToolUseId: "mcp_use_1",
      isError: false,
      content: [{ type: "text", text: "issue opened" }],
      source_position: { revision: 6, index: 0 },
    });
    const reader = createWorkInputReader({
      read: async () => ({
        rows: [
          { event: { id: "comp_wire", type: "agent.thread_context_compacted", processedAt: "2026-11-11T00:00:00.000Z" }, position: { revision: 5, index: 0 }, document: doc },
          { event: { id: "mcp_res_1", type: "agent.mcp_tool_result", processedAt: "2026-11-11T00:00:00.000Z" }, position: { revision: 6, index: 0 }, document: mcpDoc },
        ],
        cursor: "6:0",
        hasMore: false,
      }),
      consume: async () => ({ type: "consumed" }),
      waitForReadsIdle: async () => {},
    } as never);
    const page = await reader.read({ cursor: null, limit: 10, signal: new AbortController().signal });
    expect(page.events[0]).toMatchObject({
      id: "comp_wire",
      type: "agent.thread_context_compacted",
      session_thread_id: "sthr_primary",
      original_message_count: 5,
      compacted_message_count: 1,
      pre_tokens: 1500,
      replaced_range: { start_seq: 1, end_seq: 5 },
      coverage: {
        session_thread_id: "sthr_primary",
        from_revision: 1,
        from_index: 0,
        through_revision: 3,
        through_index: 0,
        through_event_id: "evt_3",
        snapshot_revision: 4,
        snapshot_index: 0,
      },
    });
    expect(page.events[1]).toMatchObject({
      id: "mcp_res_1",
      type: "agent.mcp_tool_result",
      mcp_tool_use_id: "mcp_use_1",
      is_error: false,
    });
  });
});
