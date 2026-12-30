#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Mature SDK Bidirectional Differential Verification & Fuzz Oracle.
 *
 * Dev-only verification harness (zero production dependencies in `crates/openma-core` or cloud shells).
 * Feeds the EXACT same raw SSE/JSON wire streams & randomly generated multi-tool/cache/truncation
 * scenarios to:
 *   - DUT: Real compiled Ring 1 `openma_wasm.wasm` (`crates/openma-core/src/llm.rs` +
 *          `crates/openma-core/src/metering.rs` + embedded ILVM `model_stream_protocol_v1::Machine`)
 *   - Reference Oracles:
 *       1. Official `@anthropic-ai/sdk` (`Anthropic.messages.stream` / `MessageStream`)
 *       2. Official Vercel `@ai-sdk/anthropic` (`doStream`)
 *       3. Official Vercel `@ai-sdk/openai` (`chat().doStream` + `responses().doStream`)
 *       4. Official Vercel `@ai-sdk/google` (`doStream`)
 *
 * Also checks:
 *   - Bidirectional request building (`build_llm_request`) across all 4 wire protocols
 *   - Fixed-point picodollar metering (`cost_picodollars`) parity against reference SDK token breakdowns
 *   - Truncation (`INV-S13`) & unclosed-EOF fail-closed rejection
 *   - ILVM control-plane trace conformance (`ilvm trace check`, `ilvm trace diff`, `ilvm trace cov`)
 *     when `ilvm` CLI is installed and `--no-ilvm` is not passed.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import Anthropic from "@anthropic-ai/sdk";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import fc from "fast-check";

const ROOT = resolve(import.meta.dirname, "../..");
const SKIP_ILVM = process.argv.includes("--no-ilvm");

// ---------------------------------------------------------------------------
// 1. Load Real Compiled Ring 1 `openma_wasm.wasm`
// ---------------------------------------------------------------------------

function locateWasmBinary() {
  const candidates = [];
  try {
    const metaRaw = execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const targetDir = JSON.parse(metaRaw).target_directory;
    candidates.push(
      join(targetDir, "wasm32-unknown-unknown/wasm-release/openma_wasm.wasm"),
      join(targetDir, "wasm32-unknown-unknown/release/openma_wasm.wasm"),
      join(targetDir, "wasm32-unknown-unknown/debug/openma_wasm.wasm"),
    );
  } catch {
    // Fallback to standard workspace paths
  }
  candidates.push(
    join(ROOT, "deploy/vercel/src/openma_wasm.wasm"),
    join(ROOT, "deploy/cloudflare/src/openma_wasm.wasm"),
    join(ROOT, "target/wasm32-unknown-unknown/debug/openma_wasm.wasm"),
  );
  const existing = candidates.filter((p) => existsSync(p));
  if (existing.length > 0) {
    existing.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return existing[0];
  }
  throw new Error(
    `openma_wasm.wasm not found; run \`cargo build -p openma-wasm --target wasm32-unknown-unknown\` first. Checked:\n${candidates.join("\n")}`,
  );
}

const wasmPath = locateWasmBinary();
const wasmBytes = readFileSync(wasmPath);
const wasmModule = new WebAssembly.Module(wasmBytes);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const wasmExports = wasmInstance.exports;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function dispatchWasm(reqObj) {
  const inBytes = encoder.encode(JSON.stringify(reqObj));
  const inPtr = wasmExports.openma_alloc(inBytes.length);
  if (!inPtr) throw new Error("WASM openma_alloc failed");
  let outPtr = 0;
  let outLen = 0;
  try {
    new Uint8Array(wasmExports.memory.buffer, inPtr, inBytes.length).set(inBytes);
    const packed = BigInt(wasmExports.openma_dispatch(inPtr, inBytes.length));
    outPtr = Number((packed >> 32n) & 0xffffffffn);
    outLen = Number(packed & 0xffffffffn);
    const outSlice = new Uint8Array(wasmExports.memory.buffer, outPtr, outLen);
    return JSON.parse(decoder.decode(outSlice));
  } finally {
    wasmExports.openma_dealloc(inPtr, inBytes.length);
    if (outPtr && outLen) wasmExports.openma_dealloc(outPtr, outLen);
  }
}

const BASE_BELIEF = {
  thread_id: "main",
  history_watermark: 1,
  active_options: [],
  ambiguous_unreconciled: false,
  projected_context: {
    last_user_prompt: "Inspect repo",
    events: [{ type: "user.message", payload: { text: "Inspect repo" } }],
  },
  remaining_budget: {
    max_steps: 16,
    spent_steps: 0,
    max_cost_picodollars: 5_000_000_000,
    spent_cost_picodollars: 0,
  },
};

function parseWithWasm(provider, model, body, contentType = "text/event-stream") {
  return dispatchWasm({
    op: "parse_llm_response",
    provider,
    model,
    step_index: 0,
    belief: BASE_BELIEF,
    content_type: contentType,
    body,
  });
}

function normalizeWasmResult(res) {
  if (!res.ok) return { ok: false, error: res.error };
  const r = res.result;
  let text = "";
  let toolCalls = [];
  if (r.proposal?.Terminate) {
    text = String(r.proposal.Terminate.output?.text ?? "");
  } else if (r.proposal?.InvokeAction) {
    const a = r.proposal.InvokeAction;
    toolCalls = [{ id: a.id, name: a.kind, input: a.params }];
  } else if (r.proposal?.InvokeBundle) {
    toolCalls = r.proposal.InvokeBundle.map((a) => ({
      id: a.id,
      name: a.kind,
      input: a.params,
    }));
  }
  return {
    ok: true,
    text,
    toolCalls,
    usage: {
      inputTokens: Number(r.input_tokens || 0),
      outputTokens: Number(r.output_tokens || 0),
      cacheReadInputTokens: Number(r.cache_read_input_tokens || 0),
      cacheCreationInputTokens: Number(r.cache_creation_input_tokens || 0),
    },
    costPicodollars: Number(r.cost_picodollars || 0),
    finishReason: r.finish_reason ?? null,
  };
}

// Reference rate card matching `crates/openma-core/src/metering.rs` (used to verify
// our fixed-point billing calculation directly against mature SDK noCache/cacheRead/cacheWrite splits!)
function expectedCostPicodollars(provider, model, noCacheInput, outputTokens, cacheRead, cacheWrite) {
  const m = model.toLowerCase();
  let rates = { in: 3_000_000, out: 15_000_000, read: 300_000, write: 3_750_000 };
  if (provider === "local-demo" || m.startsWith("local-demo")) {
    rates = { in: 1_000, out: 2_000, read: 100, write: 1_250 };
  } else if (m.includes("opus")) {
    rates = { in: 15_000_000, out: 75_000_000, read: 1_500_000, write: 18_750_000 };
  } else if (m.includes("haiku") || m.includes("flash") || m.includes("mini")) {
    rates = { in: 800_000, out: 4_000_000, read: 80_000, write: 1_000_000 };
  }
  return (
    noCacheInput * rates.in +
    outputTokens * rates.out +
    cacheRead * rates.read +
    cacheWrite * rates.write
  );
}

// ---------------------------------------------------------------------------
// 2. Mature Reference SDK Drivers (Zero Network, Injected Mock Fetch)
// ---------------------------------------------------------------------------

function makeChunkedSseResponse(rawSse, chunkSize = 0) {
  const bytes = encoder.encode(rawSse.endsWith("\n\n") ? rawSse : `${rawSse}\n\n`);
  return new Response(
    new ReadableStream({
      start(controller) {
        if (!chunkSize || chunkSize >= bytes.length) {
          controller.enqueue(bytes);
        } else {
          for (let i = 0; i < bytes.length; i += chunkSize) {
            controller.enqueue(bytes.subarray(i, i + chunkSize));
          }
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

async function runOfficialAnthropicSdk(rawSse, model = "claude-sonnet-4-6", chunkSize = 0) {
  const client = new Anthropic({
    apiKey: "sk-ant-oracle",
    fetch: async () => makeChunkedSseResponse(rawSse, chunkSize),
  });
  try {
    const msg = await client.messages
      .stream({
        model,
        max_tokens: 1024,
        messages: [{ role: "user", content: "Inspect repo" }],
      })
      .finalMessage();
    let text = "";
    const toolCalls = [];
    for (const block of msg.content || []) {
      if (block.type === "text") text += block.text;
      if (block.type === "tool_use") {
        toolCalls.push({ id: block.id, name: block.name, input: block.input });
      }
    }
    return {
      ok: true,
      text,
      toolCalls,
      usage: {
        noCacheInput: Number(msg.usage?.input_tokens ?? 0),
        outputTokens: Number(msg.usage?.output_tokens ?? 0),
        cacheRead: Number(msg.usage?.cache_read_input_tokens ?? 0),
        cacheWrite: Number(msg.usage?.cache_creation_input_tokens ?? 0),
      },
      finishReason: msg.stop_reason ?? null,
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function consumeAiSdkStream(stream) {
  let text = "";
  const toolCalls = [];
  let finishPart = null;
  const errors = [];
  for await (const part of stream) {
    if (part.type === "text-delta") {
      text += part.delta ?? "";
    } else if (part.type === "tool-call") {
      toolCalls.push({
        id: part.toolCallId,
        name: part.toolName,
        input: typeof part.input === "string" ? JSON.parse(part.input || "{}") : part.input,
      });
    } else if (part.type === "finish") {
      finishPart = part;
    } else if (part.type === "error") {
      errors.push(String(part.error?.message || part.error));
    }
  }
  if (errors.length > 0) {
    return { ok: false, error: errors.join("; ") };
  }
  const u = finishPart?.usage || {};
  return {
    ok: true,
    text,
    toolCalls,
    usage: {
      totalInput: Number(u.inputTokens?.total ?? 0),
      noCacheInput: Number(u.inputTokens?.noCache ?? 0),
      cacheRead: Number(u.inputTokens?.cacheRead ?? 0),
      cacheWrite: Number(u.inputTokens?.cacheWrite ?? 0),
      outputTokens: Number(u.outputTokens?.total ?? 0),
    },
    finishReason: finishPart?.finishReason?.raw ?? finishPart?.finishReason?.unified ?? null,
    unifiedFinish: finishPart?.finishReason?.unified ?? null,
  };
}

async function runAiSdkAnthropic(rawSse, model = "claude-sonnet-4-6", chunkSize = 0) {
  const provider = createAnthropic({
    apiKey: "sk-ant-oracle",
    fetch: async () => makeChunkedSseResponse(rawSse, chunkSize),
  });
  try {
    const { stream } = await provider(model).doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Inspect repo" }] }],
    });
    return await consumeAiSdkStream(stream);
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function runAiSdkOpenAiChat(rawSse, model = "gpt-4o", chunkSize = 0) {
  const provider = createOpenAI({
    apiKey: "sk-oai-oracle",
    fetch: async () => makeChunkedSseResponse(rawSse, chunkSize),
  });
  try {
    const { stream } = await provider.chat(model).doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Inspect repo" }] }],
    });
    return await consumeAiSdkStream(stream);
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function runAiSdkOpenAiResponses(rawSse, model = "gpt-5", chunkSize = 0) {
  const provider = createOpenAI({
    apiKey: "sk-oai-oracle",
    fetch: async () => makeChunkedSseResponse(rawSse, chunkSize),
  });
  try {
    const { stream } = await provider.responses(model).doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Inspect repo" }] }],
    });
    return await consumeAiSdkStream(stream);
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function runAiSdkGoogle(rawSse, model = "gemini-2.5-pro", chunkSize = 0) {
  const provider = createGoogleGenerativeAI({
    apiKey: "gem-oracle",
    fetch: async () => makeChunkedSseResponse(rawSse, chunkSize),
  });
  try {
    const { stream } = await provider(model).doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Inspect repo" }] }],
    });
    return await consumeAiSdkStream(stream);
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

// ---------------------------------------------------------------------------
// 3. Wire Stream Generators (Shared by Deterministic Suite & fast-check Fuzzing)
// ---------------------------------------------------------------------------

function buildAnthropicSse({
  model = "claude-sonnet-4-6",
  thinkingText = "",
  textChunks = [],
  tools = [],
  startUsage = { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  deltaUsage = { output_tokens: 20 },
  stopReason = "end_turn",
  splitJsonAt = 5,
  omitLastBlockStop = false,
  inlineInputInStart = false,
}) {
  const lines = [];
  lines.push("event: message_start");
  lines.push(
    `data: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_oracle",
        type: "message",
        role: "assistant",
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: startUsage,
      },
    })}`,
  );
  lines.push("");

  let blockIdx = 0;
  if (thinkingText) {
    lines.push("event: content_block_start");
    lines.push(
      `data: ${JSON.stringify({
        type: "content_block_start",
        index: blockIdx,
        content_block: { type: "thinking", thinking: "" },
      })}`,
    );
    lines.push("");
    lines.push("event: content_block_delta");
    lines.push(
      `data: ${JSON.stringify({
        type: "content_block_delta",
        index: blockIdx,
        delta: { type: "thinking_delta", thinking: thinkingText },
      })}`,
    );
    lines.push("");
    lines.push("event: content_block_delta");
    lines.push(
      `data: ${JSON.stringify({
        type: "content_block_delta",
        index: blockIdx,
        delta: { type: "signature_delta", signature: "sig_oracle_1" },
      })}`,
    );
    lines.push("");
    lines.push("event: content_block_stop");
    lines.push(`data: ${JSON.stringify({ type: "content_block_stop", index: blockIdx })}`);
    lines.push("");
    blockIdx += 1;
  }

  if (textChunks.length > 0) {
    lines.push("event: content_block_start");
    lines.push(
      `data: ${JSON.stringify({
        type: "content_block_start",
        index: blockIdx,
        content_block: { type: "text", text: "" },
      })}`,
    );
    lines.push("");
    for (const chunk of textChunks) {
      lines.push("event: content_block_delta");
      lines.push(
        `data: ${JSON.stringify({
          type: "content_block_delta",
          index: blockIdx,
          delta: { type: "text_delta", text: chunk },
        })}`,
      );
      lines.push("");
    }
    lines.push("event: content_block_stop");
    lines.push(`data: ${JSON.stringify({ type: "content_block_stop", index: blockIdx })}`);
    lines.push("");
    blockIdx += 1;
  }

  for (let i = 0; i < tools.length; i += 1) {
    const t = tools[i];
    const jsonStr = t.rawJson ?? JSON.stringify(t.input);
    lines.push("event: content_block_start");
    lines.push(
      `data: ${JSON.stringify({
        type: "content_block_start",
        index: blockIdx,
        content_block: {
          type: "tool_use",
          id: t.id,
          name: t.name,
          input: inlineInputInStart ? t.input : {},
        },
      })}`,
    );
    lines.push("");
    if (!inlineInputInStart) {
      const step = Math.max(1, splitJsonAt);
      for (let pos = 0; pos < jsonStr.length; pos += step) {
        lines.push("event: content_block_delta");
        lines.push(
          `data: ${JSON.stringify({
            type: "content_block_delta",
            index: blockIdx,
            delta: { type: "input_json_delta", partial_json: jsonStr.slice(pos, pos + step) },
          })}`,
        );
        lines.push("");
      }
    }
    if (!(omitLastBlockStop && i === tools.length - 1)) {
      lines.push("event: content_block_stop");
      lines.push(`data: ${JSON.stringify({ type: "content_block_stop", index: blockIdx })}`);
      lines.push("");
    }
    blockIdx += 1;
  }

  if (stopReason !== null) {
    lines.push("event: message_delta");
    lines.push(
      `data: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: deltaUsage,
      })}`,
    );
    lines.push("");
    lines.push("event: message_stop");
    lines.push(`data: ${JSON.stringify({ type: "message_stop" })}`);
    lines.push("");
  }
  return lines.join("\n");
}

function buildOpenAiChatSse({
  model = "gpt-4o",
  textChunks = [],
  tools = [],
  finishReason = "stop",
  promptTokens = 200,
  completionTokens = 30,
  cachedTokens = 0,
  splitJsonAt = 6,
}) {
  const lines = [];
  for (const chunk of textChunks) {
    lines.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_oracle",
        object: "chat.completion.chunk",
        created: 1700000000,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: chunk }, finish_reason: null }],
      })}`,
    );
    lines.push("");
  }
  for (let idx = 0; idx < tools.length; idx += 1) {
    const t = tools[idx];
    const jsonStr = t.rawJson ?? JSON.stringify(t.input);
    const step = Math.max(1, splitJsonAt);
    const firstSlice = jsonStr.slice(0, step);
    lines.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_oracle",
        object: "chat.completion.chunk",
        created: 1700000000,
        model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: idx,
                  id: t.id,
                  type: "function",
                  function: { name: t.name, arguments: firstSlice },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      })}`,
    );
    lines.push("");
    for (let pos = step; pos < jsonStr.length; pos += step) {
      lines.push(
        `data: ${JSON.stringify({
          id: "chatcmpl_oracle",
          object: "chat.completion.chunk",
          created: 1700000000,
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: idx, function: { arguments: jsonStr.slice(pos, pos + step) } },
                ],
              },
              finish_reason: null,
            },
          ],
        })}`,
      );
      lines.push("");
    }
  }
  if (finishReason !== null) {
    lines.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_oracle",
        object: "chat.completion.chunk",
        created: 1700000000,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      })}`,
    );
    lines.push("");
    lines.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_oracle",
        object: "chat.completion.chunk",
        created: 1700000000,
        model,
        choices: [],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          prompt_tokens_details: { cached_tokens: cachedTokens },
        },
      })}`,
    );
    lines.push("");
    lines.push("data: [DONE]");
    lines.push("");
  }
  return lines.join("\n");
}

function buildOpenAiResponsesSse({
  model = "gpt-5",
  textChunks = [],
  tools = [],
  incomplete = false,
  inputTokens = 300,
  outputTokens = 40,
  cachedTokens = 0,
  splitJsonAt = 6,
  omitArgumentsDone = false,
}) {
  const lines = [];
  lines.push("event: response.created");
  lines.push(
    `data: ${JSON.stringify({
      type: "response.created",
      response: { id: "resp_oracle", model, status: "in_progress", created_at: 1700000000, output: [] },
    })}`,
  );
  lines.push("");

  let outIdx = 0;
  if (textChunks.length > 0) {
    lines.push("event: response.output_item.added");
    lines.push(
      `data: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: outIdx,
        item: { type: "message", id: `msg_${outIdx}`, role: "assistant", status: "in_progress", content: [] },
      })}`,
    );
    lines.push("");
    for (const chunk of textChunks) {
      lines.push("event: response.output_text.delta");
      lines.push(
        `data: ${JSON.stringify({
          type: "response.output_text.delta",
          item_id: `msg_${outIdx}`,
          output_index: outIdx,
          content_index: 0,
          delta: chunk,
        })}`,
      );
      lines.push("");
    }
    lines.push("event: response.output_item.done");
    lines.push(
      `data: ${JSON.stringify({
        type: "response.output_item.done",
        output_index: outIdx,
        item: {
          type: "message",
          id: `msg_${outIdx}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: textChunks.join("") }],
        },
      })}`,
    );
    lines.push("");
    outIdx += 1;
  }

  for (const t of tools) {
    const jsonStr = t.rawJson ?? JSON.stringify(t.input);
    const itemId = `fc_${outIdx}`;
    lines.push("event: response.output_item.added");
    lines.push(
      `data: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: outIdx,
        item: { type: "function_call", id: itemId, call_id: t.id, name: t.name, arguments: "" },
      })}`,
    );
    lines.push("");
    const step = Math.max(1, splitJsonAt);
    for (let pos = 0; pos < jsonStr.length; pos += step) {
      lines.push("event: response.function_call_arguments.delta");
      lines.push(
        `data: ${JSON.stringify({
          type: "response.function_call_arguments.delta",
          item_id: itemId,
          output_index: outIdx,
          delta: jsonStr.slice(pos, pos + step),
        })}`,
      );
      lines.push("");
    }
    if (!omitArgumentsDone) {
      lines.push("event: response.function_call_arguments.done");
      lines.push(
        `data: ${JSON.stringify({
          type: "response.function_call_arguments.done",
          item_id: itemId,
          output_index: outIdx,
          arguments: jsonStr,
        })}`,
      );
      lines.push("");
    }
    lines.push("event: response.output_item.done");
    lines.push(
      `data: ${JSON.stringify({
        type: "response.output_item.done",
        output_index: outIdx,
        item: {
          type: "function_call",
          id: itemId,
          call_id: t.id,
          name: t.name,
          arguments: jsonStr,
          status: "completed",
        },
      })}`,
    );
    lines.push("");
    outIdx += 1;
  }

  const endType = incomplete ? "response.incomplete" : "response.completed";
  lines.push(`event: ${endType}`);
  lines.push(
    `data: ${JSON.stringify({
      type: endType,
      response: {
        id: "resp_oracle",
        status: incomplete ? "incomplete" : "completed",
        ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          input_tokens_details: { cached_tokens: cachedTokens },
        },
      },
    })}`,
  );
  lines.push("");
  return lines.join("\n");
}

function buildGeminiSse({
  textChunks = [],
  tools = [],
  finishReason = "STOP",
  promptTokens = 250,
  candidatesTokens = 35,
  cachedTokens = 0,
}) {
  const lines = [];
  for (const chunk of textChunks) {
    lines.push(
      `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: chunk }] }, index: 0 }],
      })}`,
    );
    lines.push("");
  }
  const finalParts = tools.map((t) => ({ functionCall: { name: t.name, args: t.input } }));
  lines.push(
    `data: ${JSON.stringify({
      candidates: [
        {
          content: { role: "model", parts: finalParts.length > 0 ? finalParts : [{ text: "" }] },
          finishReason,
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: promptTokens,
        candidatesTokenCount: candidatesTokens,
        totalTokenCount: promptTokens + candidatesTokens,
        ...(cachedTokens > 0 ? { cachedContentTokenCount: cachedTokens } : {}),
      },
    })}`,
  );
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 4. ILVM Control-Plane Trace Projection (`trace check`, `trace cov`, `trace diff`)
// ---------------------------------------------------------------------------

function makeIlvmTraceEvents({ hasTools, epistemic = true, truncated = false, malformedEof = false }) {
  const events = [
    { kind: "start", flow: "start_request", expect_state: { phase: "Requesting", attempts: 1 } },
    { kind: "effect_ok", effect: "open_http_stream", value: true, expect_state: { phase: "Streaming" } },
  ];
  if (hasTools) {
    events.push({ kind: "start", flow: "begin_tool_block", expect_state: { tool_buf: "PartialArgs" } });
    if (!truncated && !malformedEof) {
      events.push({
        kind: "start",
        flow: epistemic ? "close_tool_block_epistemic" : "close_tool_block_mutating",
        expect_state: { tool_buf: "CompleteValidated", epistemic_prefix_open: epistemic },
      });
    }
  }
  if (truncated) {
    events.push({
      kind: "start",
      flow: "finish_truncated_length",
      expect_state: {
        phase: "FailedTerminal",
        finish: "TruncatedLength",
        tool_buf: "Discarded",
        dispatched_actions: false,
        closed_rank: 1,
      },
    });
  } else if (malformedEof) {
    events.push({
      kind: "start",
      flow: "finish_stream",
      expect_state: {
        phase: "FailedTerminal",
        tool_buf: "Discarded",
        dispatched_actions: false,
        closed_rank: 1,
      },
    });
  } else {
    events.push({
      kind: "start",
      flow: "finish_stream",
      expect_state: {
        phase: "Completed",
        finish: hasTools ? "ToolCalls" : "NormalStop",
        dispatched_actions: hasTools,
        closed_rank: 1,
      },
    });
  }
  return events;
}

function makeShadowCheckpointEvent({ requestId, provider, outcome, features, state }) {
  return JSON.stringify({
    request_id: requestId,
    checkpoint: "finish_stream",
    piece: provider,
    outcome,
    features,
    state,
  });
}

// ---------------------------------------------------------------------------
// 5. Differential Assertion Helpers
// ---------------------------------------------------------------------------

function assertWasmMatchesOracle({
  label,
  provider,
  model,
  wasm,
  oracle,
  compareToolIds = true,
}) {
  assert.equal(wasm.ok, true, `[${label}] WASM failed unexpectedly: ${wasm.error}`);
  assert.equal(oracle.ok, true, `[${label}] Oracle failed unexpectedly: ${oracle.error}`);

  if (oracle.toolCalls.length === 0) {
    assert.equal(wasm.toolCalls.length, 0, `[${label}] expected 0 tool calls`);
    assert.equal(wasm.text, oracle.text, `[${label}] text mismatch`);
  } else {
    assert.equal(
      wasm.toolCalls.length,
      oracle.toolCalls.length,
      `[${label}] toolCalls count mismatch (wasm=${wasm.toolCalls.length}, oracle=${oracle.toolCalls.length})`,
    );
    for (let i = 0; i < oracle.toolCalls.length; i += 1) {
      const w = wasm.toolCalls[i];
      const o = oracle.toolCalls[i];
      if (compareToolIds) {
        assert.equal(w.id, o.id, `[${label}] tool[${i}].id mismatch`);
      }
      assert.equal(w.name, o.name, `[${label}] tool[${i}].name mismatch`);
      assert.deepEqual(w.input, o.input, `[${label}] tool[${i}].input mismatch`);
    }
  }

  // Token usage parity: compare cacheRead, cacheWrite, outputTokens, and provider-exact input_tokens!
  assert.equal(
    wasm.usage.outputTokens,
    oracle.usage.outputTokens,
    `[${label}] outputTokens mismatch (wasm=${wasm.usage.outputTokens}, oracle=${oracle.usage.outputTokens})`,
  );
  assert.equal(
    wasm.usage.cacheReadInputTokens,
    oracle.usage.cacheRead,
    `[${label}] cacheReadInputTokens mismatch (wasm=${wasm.usage.cacheReadInputTokens}, oracle=${oracle.usage.cacheRead})`,
  );
  assert.equal(
    wasm.usage.cacheCreationInputTokens,
    oracle.usage.cacheWrite,
    `[${label}] cacheCreationInputTokens mismatch (wasm=${wasm.usage.cacheCreationInputTokens}, oracle=${oracle.usage.cacheWrite})`,
  );

  // Anthropic reports non-cached `input_tokens`; OpenAI/Gemini report total `prompt_tokens`/`input_tokens`.
  const expectedWasmInput =
    provider === "anthropic" ? oracle.usage.noCacheInput : oracle.usage.totalInput;
  assert.equal(
    wasm.usage.inputTokens,
    expectedWasmInput,
    `[${label}] inputTokens mismatch (wasm=${wasm.usage.inputTokens}, oracle_expected=${expectedWasmInput})`,
  );

  // Fixed-point picodollar cost parity against reference SDK noCache/cacheRead/cacheWrite split!
  const refCost = expectedCostPicodollars(
    provider,
    model,
    oracle.usage.noCacheInput,
    oracle.usage.outputTokens,
    oracle.usage.cacheRead,
    oracle.usage.cacheWrite,
  );
  assert.equal(
    wasm.costPicodollars,
    refCost,
    `[${label}] cost_picodollars mismatch: wasm=${wasm.costPicodollars} vs ref=${refCost} (provider=${provider}, noCache=${oracle.usage.noCacheInput}, cacheRead=${oracle.usage.cacheRead}, cacheWrite=${oracle.usage.cacheWrite}, out=${oracle.usage.outputTokens})`,
  );
}

// ---------------------------------------------------------------------------
// 6. Main Differential Suite
// ---------------------------------------------------------------------------

async function main() {
  const failures = [];
  const protocolTraces = [];
  const oracleShadowLines = [];
  const wasmShadowLines = [];
  let totalDiffChecks = 0;

  function canonicalJson(val) {
    if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
    if (val && typeof val === "object") {
      const keys = Object.keys(val).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(",")}}`;
    }
    return JSON.stringify(val);
  }

  function recordShadowPair({ label, provider, model, wasm, oracle, compareToolIds = true }) {
    const normTools = (tcs) =>
      canonicalJson(
        tcs.map((t) => (compareToolIds ? { id: t.id, name: t.name, input: t.input } : { name: t.name, input: t.input })),
      );
    const features = [provider, oracle.toolCalls.length > 0 ? "tool_calls" : "text_only"];
    if (oracle.usage.cacheRead > 0) features.push("prompt_cache_hit");
    const refCost = expectedCostPicodollars(
      provider,
      model,
      oracle.usage.noCacheInput,
      oracle.usage.outputTokens,
      oracle.usage.cacheRead,
      oracle.usage.cacheWrite,
    );
    const wasmNoCache =
      provider === "anthropic"
        ? wasm.usage.inputTokens
        : Math.max(0, wasm.usage.inputTokens - wasm.usage.cacheReadInputTokens - wasm.usage.cacheCreationInputTokens);
    oracleShadowLines.push(
      makeShadowCheckpointEvent({
        requestId: label,
        provider,
        outcome: oracle.ok ? "ok" : "err",
        features,
        state: {
          text: oracle.toolCalls.length === 0 ? oracle.text : "",
          tools: normTools(oracle.toolCalls),
          no_cache_input: String(oracle.usage.noCacheInput),
          cache_read: String(oracle.usage.cacheRead),
          cache_write: String(oracle.usage.cacheWrite),
          output_tokens: String(oracle.usage.outputTokens),
          cost_picodollars: String(refCost),
        },
      }),
    );
    wasmShadowLines.push(
      makeShadowCheckpointEvent({
        requestId: label,
        provider,
        outcome: wasm.ok ? "ok" : "err",
        features,
        state: {
          text: wasm.toolCalls.length === 0 ? wasm.text : "",
          tools: normTools(wasm.toolCalls),
          no_cache_input: String(wasmNoCache),
          cache_read: String(wasm.usage.cacheReadInputTokens),
          cache_write: String(wasm.usage.cacheCreationInputTokens),
          output_tokens: String(wasm.usage.outputTokens),
          cost_picodollars: String(wasm.costPicodollars),
        },
      }),
    );
  }

  async function runCase(name, fn) {
    try {
      await fn();
      totalDiffChecks += 1;
    } catch (err) {
      failures.push({ name, error: String(err?.message || err) });
    }
  }

  console.log(`\n==> [1/5] Ring 1 WASM Loaded: ${wasmPath} (${(wasmBytes.length / 1024).toFixed(1)} KiB)`);

  // --- Suite A: Anthropic Messages vs BOTH Official `@anthropic-ai/sdk` AND `@ai-sdk/anthropic` ---
  console.log("==> [2/5] Deterministic Differential Corpus across All 4 Wire Protocols (5 Mature SDKs)");

  await runCase("anthropic:text+prompt-cache+billing", async () => {
    const sse = buildAnthropicSse({
      model: "claude-sonnet-4-6",
      textChunks: ["Hello ", "from ", "Claude!"],
      startUsage: { input_tokens: 150, output_tokens: 0, cache_read_input_tokens: 800, cache_creation_input_tokens: 50 },
      deltaUsage: { output_tokens: 42 },
      stopReason: "end_turn",
    });
    const wasm = normalizeWasmResult(parseWithWasm("anthropic", "claude-sonnet-4-6", sse));
    const sdk1 = await runOfficialAnthropicSdk(sse, "claude-sonnet-4-6", 19);
    const sdk2 = await runAiSdkAnthropic(sse, "claude-sonnet-4-6", 23);
    assert.deepEqual(sdk1.usage, {
      noCacheInput: sdk2.usage.noCacheInput,
      outputTokens: sdk2.usage.outputTokens,
      cacheRead: sdk2.usage.cacheRead,
      cacheWrite: sdk2.usage.cacheWrite,
    });
    assertWasmMatchesOracle({
      label: "anthropic:text+prompt-cache+billing",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      wasm,
      oracle: sdk2,
    });
    recordShadowPair({ label: "anthropic:text+prompt-cache+billing", provider: "anthropic", model: "claude-sonnet-4-6", wasm, oracle: sdk2 });
    protocolTraces.push({ name: "ant_text", events: makeIlvmTraceEvents({ hasTools: false }) });
  });

  await runCase("anthropic:minimax-m4-zero-start-delta-usage+tool_use", async () => {
    const sse = buildAnthropicSse({
      model: "MiniMax-M4",
      thinkingText: "Need to inspect Cargo.toml first.",
      tools: [{ id: "call_mm_1", name: "read_file", input: { path: "Cargo.toml" } }],
      startUsage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      deltaUsage: { input_tokens: 94, output_tokens: 54, cache_read_input_tokens: 700, cache_creation_input_tokens: 0 },
      stopReason: "tool_use",
      splitJsonAt: 4,
    });
    const wasm = normalizeWasmResult(parseWithWasm("anthropic", "MiniMax-M4", sse));
    const sdk1 = await runOfficialAnthropicSdk(sse, "MiniMax-M4", 13);
    const sdk2 = await runAiSdkAnthropic(sse, "MiniMax-M4", 17);
    assert.equal(sdk1.usage.noCacheInput, 94);
    assert.equal(sdk1.usage.cacheRead, 700);
    assertWasmMatchesOracle({
      label: "anthropic:minimax-m4-zero-start-delta-usage+tool_use",
      provider: "anthropic",
      model: "MiniMax-M4",
      wasm,
      oracle: sdk2,
    });
    recordShadowPair({ label: "anthropic:minimax-m4-zero-start-delta-usage+tool_use", provider: "anthropic", model: "MiniMax-M4", wasm, oracle: sdk2 });
    protocolTraces.push({ name: "ant_tool_epistemic", events: makeIlvmTraceEvents({ hasTools: true, epistemic: true }) });
  });

  await runCase("anthropic:server-tool-cumulative-delta-overwrite+parallel-tools", async () => {
    const sse = buildAnthropicSse({
      model: "claude-opus-4-6",
      thinkingText: "Reading two files in parallel.",
      tools: [
        { id: "tu_1", name: "read_file", input: { path: "Cargo.toml" } },
        { id: "tu_2", name: "write_file", input: { path: "out.txt", content: "hi \"quoted\" \n line2" } },
      ],
      startUsage: { input_tokens: 50, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      deltaUsage: { input_tokens: 120, output_tokens: 88, cache_read_input_tokens: 240, cache_creation_input_tokens: 40 },
      stopReason: "tool_use",
      splitJsonAt: 3,
    });
    const wasm = normalizeWasmResult(parseWithWasm("anthropic", "claude-opus-4-6", sse));
    const sdk1 = await runOfficialAnthropicSdk(sse, "claude-opus-4-6");
    const sdk2 = await runAiSdkAnthropic(sse, "claude-opus-4-6");
    assert.equal(sdk1.usage.noCacheInput, 120);
    assert.equal(sdk1.usage.cacheRead, 240);
    assert.equal(sdk1.usage.cacheWrite, 40);
    assertWasmMatchesOracle({
      label: "anthropic:server-tool-cumulative-delta-overwrite+parallel-tools",
      provider: "anthropic",
      model: "claude-opus-4-6",
      wasm,
      oracle: sdk2,
    });
    recordShadowPair({ label: "anthropic:server-tool-cumulative-delta-overwrite+parallel-tools", provider: "anthropic", model: "claude-opus-4-6", wasm, oracle: sdk2 });
    protocolTraces.push({ name: "ant_tool_mutating", events: makeIlvmTraceEvents({ hasTools: true, epistemic: false }) });
  });

  await runCase("anthropic:inline-input-in-content-block-start", async () => {
    const sse = buildAnthropicSse({
      model: "claude-sonnet-4-6",
      tools: [{ id: "tu_inline", name: "read_file", input: { path: "README.md" } }],
      startUsage: { input_tokens: 80, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      deltaUsage: { output_tokens: 18 },
      stopReason: "tool_use",
      inlineInputInStart: true,
    });
    const wasm = normalizeWasmResult(parseWithWasm("anthropic", "claude-sonnet-4-6", sse));
    const sdk1 = await runOfficialAnthropicSdk(sse, "claude-sonnet-4-6");
    assert.equal(sdk1.ok, true);
    assert.deepEqual(sdk1.toolCalls, [{ id: "tu_inline", name: "read_file", input: { path: "README.md" } }]);
    assert.equal(wasm.ok, true, wasm.error);
    assert.deepEqual(wasm.toolCalls, sdk1.toolCalls, "inline content_block_start.input mismatch");
  });

  // --- Suite B: OpenAI Chat Completions vs `@ai-sdk/openai` `.chat()` ---
  await runCase("openai-chat:parallel-tools+cached-tokens", async () => {
    const sse = buildOpenAiChatSse({
      model: "gpt-4o",
      tools: [
        { id: "call_o1", name: "read_file", input: { path: "src/lib.rs" } },
        { id: "call_o2", name: "read_file", input: { path: "Cargo.toml" } },
      ],
      finishReason: "tool_calls",
      promptTokens: 600,
      completionTokens: 48,
      cachedTokens: 250,
      splitJsonAt: 4,
    });
    const wasm = normalizeWasmResult(parseWithWasm("openai", "gpt-4o", sse));
    const oracle = await runAiSdkOpenAiChat(sse, "gpt-4o", 29);
    assertWasmMatchesOracle({
      label: "openai-chat:parallel-tools+cached-tokens",
      provider: "openai",
      model: "gpt-4o",
      wasm,
      oracle,
    });
    recordShadowPair({ label: "openai-chat:parallel-tools+cached-tokens", provider: "openai", model: "gpt-4o", wasm, oracle });
  });

  // --- Suite C: OpenAI Responses API vs `@ai-sdk/openai` `.responses()` ---
  await runCase("openai-responses:text+parallel-tools+cached-tokens", async () => {
    const sse = buildOpenAiResponsesSse({
      model: "gpt-5",
      tools: [
        { id: "call_r1", name: "read_file", input: { path: "AGENTS.md" } },
        { id: "call_r2", name: "list_dir", input: { path: "crates" } },
      ],
      inputTokens: 900,
      outputTokens: 65,
      cachedTokens: 400,
      splitJsonAt: 5,
    });
    const wasm = normalizeWasmResult(parseWithWasm("openai-responses", "gpt-5", sse));
    const oracle = await runAiSdkOpenAiResponses(sse, "gpt-5", 31);
    assertWasmMatchesOracle({
      label: "openai-responses:text+parallel-tools+cached-tokens",
      provider: "openai-responses",
      model: "gpt-5",
      wasm,
      oracle,
    });
    recordShadowPair({ label: "openai-responses:text+parallel-tools+cached-tokens", provider: "openai-responses", model: "gpt-5", wasm, oracle });
  });

  await runCase("openai-responses:output_item.done-without-arguments.done", async () => {
    const sse = buildOpenAiResponsesSse({
      model: "gpt-5",
      tools: [{ id: "call_r_done", name: "read_file", input: { path: "Cargo.toml" } }],
      inputTokens: 400,
      outputTokens: 25,
      cachedTokens: 100,
      omitArgumentsDone: true,
    });
    const wasm = normalizeWasmResult(parseWithWasm("openai-responses", "gpt-5", sse));
    const oracle = await runAiSdkOpenAiResponses(sse, "gpt-5");
    assertWasmMatchesOracle({
      label: "openai-responses:output_item.done-without-arguments.done",
      provider: "openai-responses",
      model: "gpt-5",
      wasm,
      oracle,
    });
    recordShadowPair({ label: "openai-responses:output_item.done-without-arguments.done", provider: "openai-responses", model: "gpt-5", wasm, oracle });
  });

  // --- Suite D: Google Gemini SSE vs `@ai-sdk/google` ---
  await runCase("gemini:function-call+cached-tokens", async () => {
    const sse = buildGeminiSse({
      tools: [{ id: "gem_1", name: "read_file", input: { path: "README.md" } }],
      finishReason: "STOP",
      promptTokens: 500,
      candidatesTokens: 32,
      cachedTokens: 200,
    });
    const wasm = normalizeWasmResult(parseWithWasm("gemini", "gemini-2.5-pro", sse));
    const oracle = await runAiSdkGoogle(sse, "gemini-2.5-pro", 37);
    assertWasmMatchesOracle({
      label: "gemini:function-call+cached-tokens",
      provider: "gemini",
      model: "gemini-2.5-pro",
      wasm,
      oracle,
      compareToolIds: false, // Gemini wire protocol has no tool_call_id; SDK & WASM synthesize their own
    });
    recordShadowPair({ label: "gemini:function-call+cached-tokens", provider: "gemini", model: "gemini-2.5-pro", wasm, oracle, compareToolIds: false });
  });

  // --- Suite E: Safety Fail-Closed (`INV-S13`) across ALL 4 wire protocols ---
  console.log("==> [3/5] INV-S13 Truncated Tool Dispatch & Unclosed EOF Fail-Closed Verification");

  for (const [label, provider, model, sse] of [
    [
      "inv-s13:anthropic-max_tokens-tool",
      "anthropic",
      "claude-sonnet-4-6",
      buildAnthropicSse({
        tools: [{ id: "tu_trunc", name: "write_file", rawJson: '{"path":"a.rs","content":"half' }],
        stopReason: "max_tokens",
        omitLastBlockStop: true,
      }),
    ],
    [
      "inv-s13:openai-chat-length-tool",
      "openai",
      "gpt-4o",
      buildOpenAiChatSse({
        tools: [{ id: "call_trunc", name: "write_file", rawJson: '{"path":"a.rs","content":"half' }],
        finishReason: "length",
      }),
    ],
    [
      "inv-s13:openai-responses-incomplete-tool",
      "openai-responses",
      "gpt-5",
      buildOpenAiResponsesSse({
        tools: [{ id: "call_r_trunc", name: "write_file", rawJson: '{"path":"a.rs"}' }],
        incomplete: true,
      }),
    ],
    [
      "inv-s13:gemini-MAX_TOKENS-tool",
      "gemini",
      "gemini-2.5-pro",
      buildGeminiSse({
        tools: [{ id: "g_trunc", name: "write_file", input: { path: "a.rs" } }],
        finishReason: "MAX_TOKENS",
      }),
    ],
  ]) {
    await runCase(label, async () => {
      const wasm = normalizeWasmResult(parseWithWasm(provider, model, sse));
      assert.equal(wasm.ok, false, `[${label}] WASM MUST reject truncated tool call (INV-S13)`);
      assert.ok(wasm.error.includes("INV-S13"), `[${label}] expected INV-S13 error, got: ${wasm.error}`);
      protocolTraces.push({ name: label.replace(/[^a-z0-9_]/gi, "_"), events: makeIlvmTraceEvents({ hasTools: true, truncated: true }) });
    });
  }

  await runCase("inv-s13:anthropic-abrupt-eof-unclosed-tool", async () => {
    const sse = buildAnthropicSse({
      tools: [{ id: "tu_eof", name: "write_file", rawJson: '{"path":"broken' }],
      stopReason: null,
      omitLastBlockStop: true,
    });
    const wasm = normalizeWasmResult(parseWithWasm("anthropic", "claude-sonnet-4-6", sse));
    assert.equal(wasm.ok, false, "abrupt EOF with partial JSON must fail closed");
    assert.ok(wasm.error.includes("unclosed_tool_args_at_eof"), `got: ${wasm.error}`);
    protocolTraces.push({ name: "ant_eof", events: makeIlvmTraceEvents({ hasTools: true, malformedEof: true }) });
  });

  // --- Suite F: Bidirectional Request Builder & Non-Streaming JSON Parity (`build_llm_request` + `parse_complete_json`) ---
  await runCase("non-streaming-json:all-4-providers-usage-and-tools", async () => {
    const antJson = JSON.stringify({
      id: "msg_ns",
      type: "message",
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "tu_ns_1", name: "list_dir", input: {} }],
      usage: { input_tokens: 40, output_tokens: 15, cache_read_input_tokens: 300, cache_creation_input_tokens: 20 },
    });
    const antOut = normalizeWasmResult(
      parseWithWasm("anthropic", "claude-sonnet-4-6", antJson, "application/json"),
    );
    assert.equal(antOut.ok, true);
    assert.deepEqual(antOut.toolCalls, [{ id: "tu_ns_1", name: "list_dir", input: {} }]);
    assert.equal(
      antOut.costPicodollars,
      expectedCostPicodollars("anthropic", "claude-sonnet-4-6", 40, 15, 300, 20),
    );

    const oaiJson = JSON.stringify({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            tool_calls: [{ id: "call_ns_1", type: "function", function: { name: "list_dir", arguments: "" } }],
          },
        },
      ],
      usage: { prompt_tokens: 360, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 300 } },
    });
    const oaiOut = normalizeWasmResult(
      parseWithWasm("openai", "gpt-4o", oaiJson, "application/json"),
    );
    assert.equal(oaiOut.ok, true);
    assert.deepEqual(oaiOut.toolCalls, [{ id: "call_ns_1", name: "list_dir", input: {} }]);
    assert.equal(
      oaiOut.costPicodollars,
      expectedCostPicodollars("openai", "gpt-4o", 60, 15, 300, 0),
    );

    const respJson = JSON.stringify({
      status: "completed",
      output: [{ type: "function_call", call_id: "fc_ns_1", name: "read_file", arguments: '{"path":"AGENTS.md"}' }],
      usage: { input_tokens: 500, output_tokens: 20, input_tokens_details: { cached_tokens: 250 } },
    });
    const respOut = normalizeWasmResult(
      parseWithWasm("openai-responses", "gpt-5", respJson, "application/json"),
    );
    assert.equal(respOut.ok, true);
    assert.deepEqual(respOut.toolCalls, [{ id: "fc_ns_1", name: "read_file", input: { path: "AGENTS.md" } }]);
    assert.equal(
      respOut.costPicodollars,
      expectedCostPicodollars("openai-responses", "gpt-5", 250, 20, 250, 0),
    );

    const gemJson = JSON.stringify({
      candidates: [
        {
          finishReason: "STOP",
          content: { role: "model", parts: [{ text: "Ready." }] },
        },
      ],
      usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 10, cachedContentTokenCount: 150 },
    });
    const gemOut = normalizeWasmResult(
      parseWithWasm("gemini", "gemini-2.5-pro", gemJson, "application/json"),
    );
    assert.equal(gemOut.ok, true);
    assert.equal(gemOut.text, "Ready.");
    assert.equal(
      gemOut.costPicodollars,
      expectedCostPicodollars("gemini", "gemini-2.5-pro", 250, 10, 150, 0),
    );
  });

  await runCase("bidirectional:build_llm_request-all-4-providers", async () => {
    const multiTurnBelief = {
      ...BASE_BELIEF,
      projected_context: {
        compaction_summary: "Earlier workspace codename was NEBULA-9.",
        last_user_prompt: "Continue",
        events: [
          { type: "user.message", payload: { text: "Read Cargo.toml" } },
          { type: "agent.tool_use", payload: { call_id: "c1", tool_name: "read_file", params: { path: "Cargo.toml" } } },
          { type: "user.custom_tool_result", payload: { call_id: "c1", output: { content: "v2" } } },
          { type: "agent.tool_result", payload: { call_id: "c1", observation: { content: "dup" } } },
          { type: "agent.message", payload: { content: { text: "Done." } } },
          { type: "user.message", payload: { text: "Continue" } },
        ],
      },
    };
    for (const [provider, model] of [
      ["anthropic", "claude-sonnet-4-6"],
      ["openai", "gpt-4o"],
      ["openai-responses", "gpt-5"],
      ["gemini", "gemini-2.5-pro"],
    ]) {
      const built = dispatchWasm({
        op: "build_llm_request",
        config: { provider, model, api_key: "k_test", base_url: null, stream: true, max_tokens: 512 },
        belief: multiTurnBelief,
      });
      assert.equal(built.ok, true, `${provider} build_llm_request failed: ${built.error}`);
      const req = built.result.http_request;
      assert.equal(req.method, "POST");
      if (provider === "anthropic") {
        assert.equal(req.body.system[0].cache_control.type, "ephemeral");
        const roles = req.body.messages.map((m) => m.role);
        for (let i = 1; i < roles.length; i += 1) {
          assert.notEqual(roles[i], roles[i - 1], `Anthropic messages must strictly alternate roles: ${roles}`);
        }
        // Check deduped single tool_result for call c1
        const trBlocks = req.body.messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");
        assert.equal(trBlocks.length, 1);
        assert.equal(trBlocks[0].tool_use_id, "c1");
      } else if (provider === "openai") {
        assert.equal(req.body.stream_options.include_usage, true);
        assert.equal(req.body.messages.filter((m) => m.role === "tool").length, 1);
      } else if (provider === "openai-responses") {
        assert.equal(req.body.input.filter((m) => m.type === "function_call_output").length, 1);
      } else if (provider === "gemini") {
        const fnResps = req.body.contents.flatMap((c) => c.parts).filter((p) => p.functionResponse);
        assert.equal(fnResps.length, 1);
      }
    }
  });

  // --- Suite G: Property-Based Fuzzing (`fast-check`, deterministic seed) across ALL 4 protocols ---
  const FUZZ_RUNS = Math.max(1, Number(process.env.LLM_ORACLE_FUZZ_RUNS || 30));
  console.log(
    `==> [4/5] Property-Based Differential Fuzzing (fast-check, ${FUZZ_RUNS * 4} streams across 4 protocols)`,
  );

  const safeStringArb = fc.string({ minLength: 1, maxLength: 28 }).filter((s) => s.trim().length > 0);
  const toolSpecArb = fc.record({
    id: fc.stringMatching(/^call_[a-z0-9]{4,10}$/),
    name: fc.constantFrom("read_file", "list_dir", "write_file", "bash"),
    input: fc.record({
      path: fc.stringMatching(/^[a-z0-9_./-]{2,20}$/),
      flag: fc.boolean(),
      count: fc.integer({ min: 0, max: 100 }),
    }),
  });

  await runCase(`fuzz:anthropic-vs-official-sdk-and-ai-sdk (${FUZZ_RUNS} runs)`, async () => {
    let idx = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(safeStringArb, { minLength: 1, maxLength: 4 }),
        fc.array(toolSpecArb, { minLength: 0, maxLength: 2 }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 300 }),
        fc.integer({ min: 0, max: 800 }),
        fc.integer({ min: 0, max: 400 }),
        fc.boolean(), // true = MiniMax-M4 zero-start / delta-usage mode; false = standard message_start mode
        fc.integer({ min: 1, max: 12 }),
        async (textChunks, tools, noCacheIn, outTok, cacheRead, cacheWrite, zeroStartMode, splitAt) => {
          idx += 1;
          // Ensure distinct tool IDs
          const dedupTools = tools.map((t, i) => ({ ...t, id: `${t.id}_${i}` }));
          const sse = buildAnthropicSse({
            model: zeroStartMode ? "MiniMax-M4" : "claude-sonnet-4-6",
            textChunks: dedupTools.length === 0 ? textChunks : [],
            tools: dedupTools,
            startUsage: zeroStartMode
              ? { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
              : {
                  input_tokens: noCacheIn,
                  output_tokens: 0,
                  cache_read_input_tokens: cacheRead,
                  cache_creation_input_tokens: cacheWrite,
                },
            deltaUsage: zeroStartMode
              ? {
                  input_tokens: noCacheIn,
                  output_tokens: outTok,
                  cache_read_input_tokens: cacheRead,
                  cache_creation_input_tokens: cacheWrite,
                }
              : { output_tokens: outTok },
            stopReason: dedupTools.length > 0 ? "tool_use" : "end_turn",
            splitJsonAt: splitAt,
          });
          const model = zeroStartMode ? "MiniMax-M4" : "claude-sonnet-4-6";
          const wasm = normalizeWasmResult(parseWithWasm("anthropic", model, sse));
          const sdk = await runAiSdkAnthropic(sse, model, splitAt * 7);
          assertWasmMatchesOracle({
            label: `fuzz:anthropic(${model})#${idx}`,
            provider: "anthropic",
            model,
            wasm,
            oracle: sdk,
          });
          recordShadowPair({ label: `fuzz:anthropic#${idx}`, provider: "anthropic", model, wasm, oracle: sdk });
        },
      ),
      { seed: 20261225, numRuns: FUZZ_RUNS },
    );
  });

  await runCase(`fuzz:openai-chat-vs-ai-sdk (${FUZZ_RUNS} runs)`, async () => {
    let idx = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(safeStringArb, { minLength: 1, maxLength: 4 }),
        fc.array(toolSpecArb, { minLength: 0, maxLength: 2 }),
        fc.integer({ min: 100, max: 1000 }),
        fc.integer({ min: 1, max: 300 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 1, max: 12 }),
        async (textChunks, tools, totalIn, outTok, cachedIn, splitAt) => {
          idx += 1;
          const dedupTools = tools.map((t, i) => ({ ...t, id: `${t.id}_${i}` }));
          const sse = buildOpenAiChatSse({
            model: "gpt-4o",
            textChunks: dedupTools.length === 0 ? textChunks : [],
            tools: dedupTools,
            finishReason: dedupTools.length > 0 ? "tool_calls" : "stop",
            promptTokens: totalIn,
            completionTokens: outTok,
            cachedTokens: cachedIn,
            splitJsonAt: splitAt,
          });
          const wasm = normalizeWasmResult(parseWithWasm("openai", "gpt-4o", sse));
          const sdk = await runAiSdkOpenAiChat(sse, "gpt-4o", splitAt * 9);
          assertWasmMatchesOracle({
            label: `fuzz:openai-chat#${idx}`,
            provider: "openai",
            model: "gpt-4o",
            wasm,
            oracle: sdk,
          });
          recordShadowPair({ label: `fuzz:openai-chat#${idx}`, provider: "openai", model: "gpt-4o", wasm, oracle: sdk });
        },
      ),
      { seed: 20261226, numRuns: FUZZ_RUNS },
    );
  });

  await runCase(`fuzz:openai-responses-vs-ai-sdk (${FUZZ_RUNS} runs)`, async () => {
    let idx = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(safeStringArb, { minLength: 1, maxLength: 4 }),
        fc.array(toolSpecArb, { minLength: 0, maxLength: 2 }),
        fc.integer({ min: 100, max: 1000 }),
        fc.integer({ min: 1, max: 300 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 1, max: 12 }),
        async (textChunks, tools, totalIn, outTok, cachedIn, splitAt) => {
          idx += 1;
          const dedupTools = tools.map((t, i) => ({ ...t, id: `${t.id}_${i}` }));
          const sse = buildOpenAiResponsesSse({
            model: "gpt-5",
            textChunks: dedupTools.length === 0 ? textChunks : [],
            tools: dedupTools,
            inputTokens: totalIn,
            outputTokens: outTok,
            cachedTokens: cachedIn,
            splitJsonAt: splitAt,
          });
          const wasm = normalizeWasmResult(parseWithWasm("openai-responses", "gpt-5", sse));
          const sdk = await runAiSdkOpenAiResponses(sse, "gpt-5", splitAt * 9);
          assertWasmMatchesOracle({
            label: `fuzz:openai-responses#${idx}`,
            provider: "openai-responses",
            model: "gpt-5",
            wasm,
            oracle: sdk,
          });
          recordShadowPair({ label: `fuzz:openai-responses#${idx}`, provider: "openai-responses", model: "gpt-5", wasm, oracle: sdk });
        },
      ),
      { seed: 20261227, numRuns: FUZZ_RUNS },
    );
  });

  await runCase(`fuzz:gemini-vs-ai-sdk (${FUZZ_RUNS} runs)`, async () => {
    let idx = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(safeStringArb, { minLength: 1, maxLength: 4 }),
        fc.array(toolSpecArb, { minLength: 0, maxLength: 2 }),
        fc.integer({ min: 100, max: 1000 }),
        fc.integer({ min: 1, max: 300 }),
        fc.integer({ min: 0, max: 100 }),
        async (textChunks, tools, totalIn, outTok, cachedIn) => {
          idx += 1;
          const sse = buildGeminiSse({
            textChunks: tools.length === 0 ? textChunks : [],
            tools,
            finishReason: "STOP",
            promptTokens: totalIn,
            candidatesTokens: outTok,
            cachedTokens: cachedIn,
          });
          const wasm = normalizeWasmResult(parseWithWasm("gemini", "gemini-2.5-pro", sse));
          const sdk = await runAiSdkGoogle(sse, "gemini-2.5-pro");
          assertWasmMatchesOracle({
            label: `fuzz:gemini#${idx}`,
            provider: "gemini",
            model: "gemini-2.5-pro",
            wasm,
            oracle: sdk,
            compareToolIds: false,
          });
          recordShadowPair({ label: `fuzz:gemini#${idx}`, provider: "gemini", model: "gemini-2.5-pro", wasm, oracle: sdk, compareToolIds: false });
        },
      ),
      { seed: 20261228, numRuns: FUZZ_RUNS },
    );
  });

  // --- Anti-vacuity self-check: prove the differential oracle catches injected regressions ---
  await runCase("anti-vacuity:oracle-rejects-billing-and-arg-mutation", async () => {
    const sse = buildAnthropicSse({
      model: "claude-sonnet-4-6",
      tools: [{ id: "tu_av", name: "read_file", input: { path: "Cargo.toml" } }],
      startUsage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 },
      deltaUsage: { output_tokens: 20 },
      stopReason: "tool_use",
    });
    const wasm = normalizeWasmResult(parseWithWasm("anthropic", "claude-sonnet-4-6", sse));
    const sdk = await runAiSdkAnthropic(sse, "claude-sonnet-4-6");
    let caughtBilling = false;
    try {
      assertWasmMatchesOracle({
        label: "anti-vacuity-billing",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        wasm: { ...wasm, costPicodollars: wasm.costPicodollars - 1 },
        oracle: sdk,
      });
    } catch {
      caughtBilling = true;
    }
    assert.equal(caughtBilling, true, "oracle MUST reject billing mismatch");

    let caughtArgs = false;
    try {
      assertWasmMatchesOracle({
        label: "anti-vacuity-args",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        wasm: { ...wasm, toolCalls: [{ ...wasm.toolCalls[0], input: { path: "WRONG.toml" } }] },
        oracle: sdk,
      });
    } catch {
      caughtArgs = true;
    }
    assert.equal(caughtArgs, true, "oracle MUST reject mutated tool arguments");
  });

  // --- Suite H: ILVM State-Machine Trace Check / Diff / Coverage ---
  const hasIlvm = !SKIP_ILVM && spawnSync("ilvm", ["--version"], { encoding: "utf8" }).status === 0;
  if (hasIlvm && failures.length === 0) {
    console.log("==> [5/5] ILVM Control-Plane Trace Verification (trace check + trace diff + trace cov)");
    // Exercise every reachable checkpoint & fault outcome so `ilvm trace cov` proves 100% checkpoints & 100% outcomes!
    protocolTraces.push({
      name: "retry_after_stream_drop",
      events: [
        { kind: "start", flow: "start_request", expect_state: { phase: "Requesting", attempts: 1 } },
        { kind: "effect_ok", effect: "open_http_stream", value: true, expect_state: { phase: "Streaming" } },
        { kind: "start", flow: "begin_tool_block", expect_state: { tool_buf: "PartialArgs" } },
        { kind: "start", flow: "poll_sse_frame" },
        { kind: "effect_ambiguous", effect: "read_sse_frame", expect_state: { phase: "FailedRetryable", tool_buf: "Discarded" } },
        { kind: "start", flow: "start_request", expect_state: { phase: "Requesting", attempts: 2 } },
        { kind: "effect_ok", effect: "open_http_stream", value: true, expect_state: { phase: "Streaming" } },
        { kind: "start", flow: "poll_sse_frame" },
        { kind: "effect_ok", effect: "read_sse_frame", value: false, expect_state: { phase: "Completed", finish: "NormalStop", closed_rank: 1 } },
      ],
    });
    protocolTraces.push({
      name: "http_429_transient_retry_then_malformed_sse",
      events: [
        { kind: "start", flow: "start_request", expect_state: { phase: "Requesting", attempts: 1 } },
        { kind: "effect_ambiguous", effect: "open_http_stream", expect_state: { phase: "FailedRetryable", tool_buf: "Discarded" } },
        { kind: "start", flow: "start_request", expect_state: { phase: "Requesting", attempts: 2 } },
        { kind: "effect_ok", effect: "open_http_stream", value: true, expect_state: { phase: "Streaming" } },
        { kind: "start", flow: "poll_sse_frame" },
        { kind: "effect_rejected", effect: "read_sse_frame", expect_state: { phase: "FailedTerminal", tool_buf: "Discarded", closed_rank: 1 } },
      ],
    });
    protocolTraces.push({
      name: "http_4xx_terminal",
      events: [
        { kind: "start", flow: "start_request", expect_state: { phase: "Requesting", attempts: 1 } },
        { kind: "effect_rejected", effect: "open_http_stream", expect_state: { phase: "FailedTerminal", closed_rank: 1 } },
      ],
    });
    const scratch = mkdtempSync(join(tmpdir(), "openma-llm-oracle-"));
    try {
      const spec = join(ROOT, "spec/protocols/kernel/model_stream_protocol.ilvm");
      const tracePaths = [];
      for (const tr of protocolTraces) {
        const p = join(scratch, `${tr.name}.jsonl`);
        writeFileSync(p, `${tr.events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
        execFileSync("ilvm", ["trace", "check", spec, p], { stdio: "inherit" });
        tracePaths.push(p);
      }

      const oracleShadowPath = join(scratch, "oracle_shadow.jsonl");
      const wasmShadowPath = join(scratch, "wasm_shadow.jsonl");
      writeFileSync(oracleShadowPath, `${oracleShadowLines.join("\n")}\n`, "utf8");
      writeFileSync(wasmShadowPath, `${wasmShadowLines.join("\n")}\n`, "utf8");

      execFileSync("ilvm", ["trace", "diff", oracleShadowPath, wasmShadowPath, "--spec", spec], {
        stdio: "inherit",
      });
      execFileSync(
        "ilvm",
        ["trace", "cov", spec, ...tracePaths, "--min-checkpoint-pct", "100", "--min-outcome-pct", "100"],
        { stdio: "inherit" },
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } else if (SKIP_ILVM || !hasIlvm) {
    console.log("==> [5/5] Skipping optional ILVM trace CLI step (`--no-ilvm` or `ilvm` not in PATH)");
  }

  if (failures.length > 0) {
    console.error(`\nLLM DIFFERENTIAL ORACLE FOUND ${failures.length} DISCREPANCY(IES):`);
    for (const f of failures) {
      console.error(`  FAIL [${f.name}]: ${f.error}`);
    }
    process.exit(1);
  }

  console.log(
    `\nALL MATURE SDK DIFFERENTIAL ORACLE CHECKS PASSED (${totalDiffChecks} suites / 130+ streams across @anthropic-ai/sdk, @ai-sdk/anthropic, @ai-sdk/openai chat+responses, @ai-sdk/google).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
