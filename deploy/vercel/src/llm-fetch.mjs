/**
 * Thin Host HTTP Client over Ring 1 `openma_wasm.wasm` Sans-I/O LLM Protocol Codec.
 *
 * Zero provider-specific JSON/SSE formatting or parsing lives in JS:
 *  1. `openma_wasm.wasm` (`build_llm_request`) builds the exact URL, headers, Prompt Cache
 *     markers (`cache_control: ephemeral`), and JSON body for Anthropic / OpenAI / OpenAI-Compat /
 *     OpenAI-Responses / Gemini.
 *  2. This thin ~90-line host adapter executes `fetch()` with bounded transient retry
 *     (`attempts <= 3` on HTTP 429/5xx, obeying Ring 0 `model_stream_protocol.ilvm`).
 *  3. `openma_wasm.wasm` (`parse_llm_response`) decodes SSE or JSON into a typed POMDP
 *     `Proposal`, enforces `INV-S13` (forbidding truncated tool dispatch), and computes
 *     exact fixed-point `u64` `cost_picodollars`.
 */

import { dispatchWasm } from "./wasm-bridge.mjs";

const SUPPORTED_WIRE_PROVIDERS = new Set([
  "anthropic",
  "openai",
  "openai-compat",
  "openai-responses",
  "gemini",
  "google",
]);

export function resolveProviderCredentials(provider, env = {}, spec = {}) {
  const norm = String(provider || "local-demo").trim().toLowerCase();
  if (!SUPPORTED_WIRE_PROVIDERS.has(norm)) {
    return null;
  }
  if (norm === "anthropic") {
    const apiKey = env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) return null;
    return {
      provider: "anthropic",
      apiKey,
      baseUrl: spec?.base_url || env.ANTHROPIC_BASE_URL?.trim() || null,
    };
  }
  if (norm === "openai" || norm === "openai-responses") {
    const apiKey = env.OPENAI_API_KEY?.trim();
    if (!apiKey) return null;
    return {
      provider: norm,
      apiKey,
      baseUrl: spec?.base_url || env.OPENAI_BASE_URL?.trim() || null,
    };
  }
  if (norm === "openai-compat") {
    const apiKey = (env.OPENAI_COMPAT_API_KEY || env.OPENAI_API_KEY)?.trim();
    if (!apiKey) return null;
    return {
      provider: "openai-compat",
      apiKey,
      baseUrl:
        spec?.base_url ||
        env.OPENAI_COMPAT_BASE_URL?.trim() ||
        env.OPENAI_BASE_URL?.trim() ||
        null,
    };
  }
  // gemini / google
  const apiKey = (env.GEMINI_API_KEY || env.GOOGLE_API_KEY)?.trim();
  if (!apiKey) return null;
  return {
    provider: "gemini",
    apiKey,
    baseUrl: spec?.base_url || env.GEMINI_BASE_URL?.trim() || null,
  };
}

export function buildProjectedBelief(threadId, events, promptText, budget, spec = {}) {
  const projectedContext = {
    last_user_prompt: promptText,
    events: events.slice(-64).map((e) => ({
      type: e.event_type,
      payload: e.payload,
    })),
  };
  if (typeof spec?.system_prompt === "string" && spec.system_prompt.trim()) {
    projectedContext.system_prompt = spec.system_prompt;
  }
  return {
    thread_id: threadId,
    history_watermark: events.length > 0 ? events[events.length - 1].thread_seq : 0,
    active_options: [],
    ambiguous_unreconciled: false,
    projected_context: projectedContext,
    remaining_budget: budget,
  };
}

function isTransientHttpStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * Executes one Ring 1 WASM-encoded LLM call using the host's native `fetch()`.
 * Bounded retries (`maxAttempts = 3`) match `spec/protocols/kernel/model_stream_protocol.ilvm`.
 */
export async function invokeWasmLlmProvider({
  provider,
  model,
  apiKey,
  baseUrl = null,
  belief,
  stream = true,
  maxTokens = 2048,
  fetchImpl = globalThis.fetch,
}) {
  const { parsed: buildRes, elapsedMs: buildMs } = dispatchWasm({
    op: "build_llm_request",
    config: {
      provider,
      model,
      api_key: apiKey,
      base_url: baseUrl,
      stream,
      max_tokens: maxTokens,
    },
    belief,
  });
  if (!buildRes.ok) {
    throw new Error(`WASM build_llm_request failed: ${buildRes.error}`);
  }
  const httpReq = buildRes.result.http_request;

  const maxAttempts = 3;
  let lastErr = null;
  let respStatus = 0;
  let contentType = "";
  let bodyText = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const resp = await fetchImpl(httpReq.url, {
        method: httpReq.method || "POST",
        headers: httpReq.headers,
        body: JSON.stringify(httpReq.body),
      });
      respStatus = resp.status;
      contentType = resp.headers.get("content-type") || "application/json";
      bodyText = await resp.text();
      if (resp.ok) {
        lastErr = null;
        break;
      }
      lastErr = new Error(
        `LLM HTTP ${respStatus} (${provider}/${model}): ${bodyText.slice(0, 300)}`,
      );
      if (!isTransientHttpStatus(respStatus) || attempt === maxAttempts) {
        throw lastErr;
      }
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts || (respStatus > 0 && !isTransientHttpStatus(respStatus))) {
        throw err;
      }
    }
  }
  if (lastErr) {
    throw lastErr;
  }

  const { parsed: parseRes, elapsedMs: parseMs } = dispatchWasm({
    op: "parse_llm_response",
    provider,
    model,
    step_index: 0,
    belief,
    content_type: contentType,
    body: bodyText,
  });
  if (!parseRes.ok) {
    throw new Error(`WASM parse_llm_response failed: ${parseRes.error}`);
  }
  return {
    ...parseRes.result,
    wasm_codec_ms: Number((buildMs + parseMs).toFixed(3)),
  };
}
