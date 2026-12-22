// --- Model Card ---

export interface ModelCard {
  id: string;
  /** Tenant-unique handle. Agents reference cards via `agent.model = card.model_id`. */
  model_id: string;
  /** LLM string sent to the provider on each turn (e.g. "claude-sonnet-4-6"). */
  model: string;
  /** Pi provider id. Legacy ant/oai aliases remain accepted. */
  provider: string;
  api_key_preview?: string; // last 4 chars only, for display
  base_url?: string;        // custom base URL (compatible providers)
  custom_headers?: Record<string, string>; // custom HTTP headers (compatible providers)
  /** Pi-native serializable Model fields for custom/catalog overrides. */
  pi_config?: Record<string, unknown>;
  /** List prices used to compute a session's `list_cost`. Absent = unpriced:
   * session budgets are inactive for sessions on this card. */
  pricing?: ModelPricing;
  is_default?: boolean;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

/**
 * Model list prices, in USD per million tokens, as decimal strings
 * (e.g. "3", "0.30"). `version` versions the shape; `effective_at` records when
 * these prices took effect (informational, ISO-8601).
 */
export interface ModelPricing {
  version: 1;
  currency: "USD";
  effective_at?: string;
  input_per_mtok: string;
  output_per_mtok: string;
  cache_read_per_mtok?: string;
  cache_write_per_mtok?: string;
}

// --- Agent ---

export interface ToolsetConfig {
  type: string; // "agent_toolset_20260401"
  default_config?: {
    enabled: boolean;
    permission_policy?: { type: "always_allow" | "always_ask" | "auto" };
  };
  configs?: Array<{
    name: string;
    enabled: boolean;
    permission_policy?: { type: "always_allow" | "always_ask" | "auto" };
    allowed_domains?: string[];
    blocked_domains?: string[];
    max_content_tokens?: number | null;
    url_sources?: unknown | null;
    user_location?: unknown | null;
  }>;
}

export interface CustomToolConfig {
  type: "custom";
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type ToolConfig = ToolsetConfig | CustomToolConfig;

export type MultiagentConfig<T> = {
  type: "multiagent_20261001";
  advisor: { type: "disabled" };
  subagents: { type: "disabled" } | {
    type: "enabled";
    inline_agents: { type: "enabled" } | { type: "disabled" };
    predefined_agents: T[];
  };
  workflows: { type: "disabled" };
};

export type RuntimeAgentConfig = Omit<AgentConfig, "multiagent"> & {
  multiagent?: MultiagentConfig<Omit<AgentConfig, "multiagent"> & {
    type: "agent";
    mcp_servers: NonNullable<AgentConfig["mcp_servers"]>;
    skills: NonNullable<AgentConfig["skills"]>;
  }>;
};

export interface AgentConfig {
  id: string;
  name: string;
  model: string | {
    id: string;
    effort?: "low" | "medium" | "high" | "xhigh" | "max";
    inference_geo?: string;
    provider_options?: Record<string, unknown>;
    speed?: "standard" | "fast";
    /** OMA: per-turn output token ceiling (catalog default when unset). */
    max_tokens?: number;
  };
  system: string;
  tools: ToolConfig[];
  mcp_servers?: Array<
    | {
        name: string;
        type: "url" | "http";
        url: string;
        authorization_token?: string;
      }
    | {
        /** Standard MCP stdio transport, launched by the sandbox Agent. */
        name: string;
        type: "stdio";
        command: string;
        args?: string[];
        env?: Record<string, string>;
      }
  >;
  skills?: Array<{ skill_id: string; type: string; version?: string }>;
  /** @deprecated Not consumed by the managed runtime. */
  callable_agents?: Array<{ type: "agent"; id: string; version?: number }>;
  multiagent?: MultiagentConfig<{ type: "agent"; id: string; version: number }>;
  /**
   * Optional auxiliary model used by tools for in-process LLM work
   * (e.g. web_fetch summarization). Same shape as `model`.
   * When unset, tools that would benefit from summarization fall back to
   * returning raw content. Set this to opt into compressed tool results.
   */
  aux_model?: string | {
    id: string;
    effort?: "low" | "medium" | "high" | "xhigh" | "max";
    inference_geo?: string;
    provider_options?: Record<string, unknown>;
    speed?: "standard" | "fast";
  };
  harness?: string;
  /** ACP process configuration for the `acp-sandbox` harness. The process is
   * spawned inside the session Sandbox through SandboxDuplexProcessPort; the
   * OpenMA host retains ownership of the ACP loop and canonical event stream. */
  acp?: {
    agent: {
      /** Canonical ACP registry id. Enables the matching native-state adapter;
       * legacy records without it fall back to matching the command basename. */
      id?: string;
      /** Explicit process (Harbor's `local` distribution). Exactly one of
       * `command` or `registry` is set. */
      command?: string;
      /** Pinned ACP registry reference such as `claude-acp@0.94.0` or `pi-acp@0.1.9`; the
       * sandbox installs it and spawns a generated launcher. */
      registry?: string;
      /** Exact Pi SDK version (`@earendil-works/pi-coding-agent`, `>=1.3.0 <2`) for `pi-acp@0.1.9`. */
      pi_version?: string;
      args?: string[];
      env?: Record<string, string | undefined>;
      cwd?: string;
    };
    restart?: {
      mode: "never" | "on-crash" | "always";
      max_restarts?: number;
      window_ms?: number;
    };
    /** acp-proxy only: how long the local daemon keeps an idle ACP child.
     * Ignored for acp-sandbox, whose child lives one execution (design §0.6). */
    idle_timeout_ms?: number;
    per_turn_timeout_ms?: number;
  };
  /**
   * When set, agent runs on a user-registered local ACP runtime instead of
   * OMA's cloud SessionDO loop. `harness` MUST be "acp-proxy" for this to
   * take effect; SessionDO routes the AcpProxyHarness which proxies via the
   * RuntimeRoom DO addressed by `runtime_id` to the daemon, which spawns the
   * ACP child identified by `acp_agent_id` (matching KNOWN_ACP_AGENTS).
   */
  runtime_binding?: {
    runtime_id: string;
    acp_agent_id: string;
    /**
     * Skill ids the user wants HIDDEN from this agent's ACP child. Default
     * (omitted / empty) = all locally-detected skills allowed. Each id matches
     * a skill the daemon reported in the runtime hello manifest's
     * `local_skills[acp_agent_id]`. Daemon enforces by NOT symlinking the
     * blocked dir into spawn cwd's CLAUDE_CONFIG_DIR.
     */
    local_skill_blocklist?: string[];
  };
  description?: string;
  metadata?: Record<string, unknown>;
  /**
   * Opt-in registry of prompt IDs (managed by appendable-prompts subsystem)
   * to inject as additional system prompt segments at session/turn start.
   * Resolved by session-do at init; empty/missing = no extra segments.
   */
  appendable_prompts?: string[];
  /** OMA compaction policy (Anthropic Messages context_management shape). */
  context_management?: {
    edits: Array<{
      type: "compact" | "compact_20260112";
      trigger?: { type: "input_tokens"; value: number };
      instructions?: string;
      pause_after_compaction?: boolean;
    }>;
  };
  /** OpenAI Agents SDK model_settings compaction shape (under `_oma` on API agents). */
  model_settings?: {
    max_tokens?: number;
    context_management?: Array<{
      type: "compaction";
      compact_threshold: number;
    }>;
  };
  /**
   * Opt-in built-in delegation tool. When true, the harness exposes a
   * `general_subagent(task)` tool that spawns a generic sub-agent thread
   * (reserved id "general"). The sub-agent inherits this agent's model
   * + sandbox, runs with a generic system prompt + a safe built-in tool
   * subset, and cannot delegate further. Bypasses the `callable_agents`
   * roster — useful for one-off task delegation without managing a
   * dedicated sub-agent definition.
   */
  enable_general_subagent?: boolean;
  version: number;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

// --- Environment ---

export interface EnvironmentConfig {
  /** Always `"environment"` on the wire — Anthropic SDK uses this discriminator
   *  to recognize the resource type. Optional so existing internal callers that
   *  construct EnvironmentConfig literals without the field still compile. */
  type?: "environment";
  id: string;
  name: string;
  description?: string;
  config: {
    type: string; // "cloud"
    packages?: {
      pip?: string[];
      npm?: string[];
      apt?: string[];
      cargo?: string[];
      gem?: string[];
      go?: string[];
    };
    networking?: {
      type: "unrestricted" | "limited";
      allowed_hosts?: string[];
      allow_mcp_servers?: boolean;
      allow_package_managers?: boolean;
    };
    /** Free-form Dockerfile body — RUN/COPY/ENV lines only. Required
     *  when `image_strategy === "dockerfile"`. The platform PREPENDS
     *  `FROM openma/sandbox-base:latest` and REJECTS user-supplied
     *  FROM/WORKDIR/USER/ENTRYPOINT/CMD (it owns those to keep the
     *  harness runtime hooks intact). */
    dockerfile?: string;
  };
  metadata?: Record<string, unknown>;
  /** OpenMA-only Environment settings carried outside official CMA `config`. */
  _oma?: {
    sandbox_image?: string;
    env?: Record<string, string>;
  };
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

// --- Session ---

export type SessionStatus = "idle" | "running" | "rescheduling" | "terminated";

export interface SessionMeta {
  /** Always `"session"` on the wire — Anthropic SDK uses this discriminator
   *  to recognize the resource type. Optional so existing internal callers
   *  that build SessionMeta literals without the field still compile. */
  type?: "session";
  id: string;
  agent_id: string;
  environment_id: string;
  title: string;
  status: SessionStatus;
  metadata?: Record<string, unknown>;
  vault_ids?: string[];
  archived_at?: string;
  updated_at?: string;
  created_at: string;
}

// --- Content Blocks ---

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ImageBlock {
  type: "image";
  source: {
    type: "base64" | "url" | "file";
    media_type?: string; // e.g. "image/jpeg", "image/png", "image/gif", "image/webp"
    data?: string;       // base64 data (when type=base64)
    url?: string;        // URL (when type=url)
    file_id?: string;    // reference to uploaded file (when type=file)
  };
}

export interface DocumentBlock {
  type: "document";
  source: {
    type: "base64" | "url" | "file" | "text";
    media_type?: string; // e.g. "application/pdf", "text/plain"
    data?: string;       // base64 data or plain text content
    url?: string;        // URL (when type=url)
    file_id?: string;    // reference to uploaded file (when type=file)
  };
  title?: string;        // optional document title
  context?: string;      // optional context about the document
  citations?: { enabled: boolean }; // optional citation support
}

export type ContentBlock = TextBlock | ImageBlock | DocumentBlock;

// --- Event Base ---

export interface EventBase {
  id?: string;
  processed_at?: string;
  /**
   * Optional causal predecessor in the product domain. v1-additive
   * (docs/trajectory-v1-spec.md "Causality"): existing data without this
   * field stays valid; consumers must not require it. Conventions:
   *   agent.tool_result.parent_event_id            → agent.tool_use.id
   *   agent.thread_message_received.parent_event_id → agent.thread_message_sent.id
   *   outcome.evaluation_end.parent_event_id        → agent.message.id evaluated
   *   user.message (wakeup).parent_event_id         → span.wakeup_scheduled.id
   * Other event types may set it where the relationship is unambiguous.
   */
  parent_event_id?: string;
  /**
   * Free-form harness/platform metadata. Wire-compatible extension point —
   * existing consumers ignore unknown fields. Use to namespace harness-emitted
   * sub-types without inventing new top-level event types (which would break
   * the wire format). Convention: include `harness: "<harness-name>"` plus
   * a `kind: "..."` discriminator inside.
   *
   * Example: a custom RAG marker reuses `user.message` as wire type and
   * tags `metadata: { harness: "rag", kind: "chunk", chunk_id: "..." }`.
   */
  metadata?: Record<string, unknown>;
}

// --- Session Events ---

export interface UserMessageEvent extends EventBase {
  type: "user.message";
  content: ContentBlock[];
}

export interface UserInterruptEvent extends EventBase {
  type: "user.interrupt";
}

export interface UserToolConfirmationEvent extends EventBase {
  type: "user.tool_confirmation";
  tool_use_id: string;
  result: "allow" | "deny";
  deny_message?: string;
}

export interface UserCustomToolResultEvent extends EventBase {
  type: "user.custom_tool_result";
  custom_tool_use_id: string;
  content: ContentBlock[];
  is_error?: boolean;
}

/** Result published by an external tool worker for a previously emitted tool use. */
export interface UserToolResultEvent extends EventBase {
  type: "user.tool_result";
  tool_use_id: string;
  content: ContentBlock[];
  is_error?: boolean;
}

export interface AgentMessageEvent extends EventBase {
  type: "agent.message";
  content: ContentBlock[];
  /** Identifier shared with the in-flight stream events
   *  (`agent.message_chunk` / `_stream_start` / `_stream_end`) that
   *  produced this final committed message. Clients group all four
   *  event types by this id to render a single message. Set when the
   *  message came from a streaming step (the common case); legacy /
   *  non-streamed messages may omit it. */
  message_id?: string;
}

export interface AgentMessageStreamStartEvent extends EventBase {
  type: "agent.message_stream_start";
  message_id: string;
}

/** A token-level delta emitted while an LLM step's text is being
 *  generated. NOT persisted to the events log (`runtime.broadcastChunk`
 *  bypasses `history.append`); only broadcast over WS/SSE and buffered
 *  in the streams table for restart recovery. Clients append `delta` to
 *  the in-progress text for `message_id`; once the matching
 *  `agent.message` (same id) lands, replace the in-progress text with
 *  the final canonical content. */
export interface AgentMessageChunkEvent extends EventBase {
  type: "agent.message_chunk";
  message_id: string;
  delta: string;
}

export interface AgentMessageStreamEndEvent extends EventBase {
  type: "agent.message_stream_end";
  message_id: string;
  /** completed = LLM finished cleanly. aborted = explicit abort
   *  (user.interrupt or harness retry). interrupted = recovery scan on
   *  cold start detected the runtime was killed mid-stream. */
  status: "completed" | "aborted" | "interrupted";
  error_text?: string;
}

/** Live thinking-block streaming. Anthropic's extended-thinking can sit
 *  for 5–30s before the canonical `agent.thinking` lands; these
 *  lifecycle + delta events let the client render reasoning as it
 *  arrives. NOT persisted to the events log — only `agent.thinking`
 *  with the same `thinking_id` is canonical history. */
export interface AgentThinkingStreamStartEvent extends EventBase {
  type: "agent.thinking_stream_start";
  thinking_id: string;
}

export interface AgentThinkingChunkEvent extends EventBase {
  type: "agent.thinking_chunk";
  thinking_id: string;
  delta: string;
}

export interface AgentThinkingStreamEndEvent extends EventBase {
  type: "agent.thinking_stream_end";
  thinking_id: string;
  status: "completed" | "aborted" | "interrupted";
}

/** Live tool-input streaming. `tool_use_id` is the same id the eventual
 *  `agent.tool_use` / `agent.mcp_tool_use` / `agent.custom_tool_use`
 *  carries, so the client can swap the in-flight bubble for the
 *  canonical tool widget once the model commits the call. NOT persisted. */
export interface AgentToolUseInputStreamStartEvent extends EventBase {
  type: "agent.tool_use_input_stream_start";
  tool_use_id: string;
  tool_name?: string;
}

export interface AgentToolUseInputChunkEvent extends EventBase {
  type: "agent.tool_use_input_chunk";
  tool_use_id: string;
  delta: string;
}

export interface AgentToolUseInputStreamEndEvent extends EventBase {
  type: "agent.tool_use_input_stream_end";
  tool_use_id: string;
  status: "completed" | "aborted" | "interrupted";
}

export interface AgentThinkingEvent extends EventBase {
  type: "agent.thinking";
  /** Reasoning text emitted by the model. Must be preserved verbatim when
   *  reconstructing assistant turns — some providers validate cryptographic
   *  signatures and reject modified blocks; others require thinking blocks
   *  in history to keep planning context. */
  text?: string;
  /** Provider-specific metadata round-tripped with the reasoning. For
   *  Anthropic: { anthropic: { signature: "...", redactedData: "..." } }.
   *  Other providers may store opaque token IDs. Pass through verbatim. */
  providerOptions?: Record<string, unknown>;
  /** Same id as the matching `agent.thinking_chunk` /
   *  `_stream_start` / `_stream_end` events. Lets the renderer swap the
   *  in-flight reasoning bubble for the canonical event. Set when the
   *  thinking came from a streaming step; legacy/non-streamed
   *  thinking events may omit it. */
  thinking_id?: string;
}

export interface AgentCustomToolUseEvent extends EventBase {
  type: "agent.custom_tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface AgentToolUseEvent extends EventBase {
  type: "agent.tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  evaluated_permission?: "allow" | "ask" | "deny";
}

export interface AgentToolResultEvent extends EventBase {
  type: "agent.tool_result";
  tool_use_id: string;
  // string for text/JSON results; ContentBlock[] for multimodal results
  // (e.g. Read tool returning an image). When ContentBlock[] is used,
  // downstream consumers (UI, scorers, projections) should extract a
  // text representation if they only need text.
  content: string | ContentBlock[];
  is_error?: boolean;
}

export interface SessionRunningEvent extends EventBase {
  type: "session.status_running";
}

export interface SessionTerminatedEvent extends EventBase {
  type: "session.status_terminated";
  reason?: string;
}

export interface SessionStatusEvent extends EventBase {
  type: "session.status_idle";
  stop_reason?: {
    type: "end_turn" | "requires_action" | "retries_exhausted" | "budget_reached";
    event_ids?: string[];
  };
}

export interface AgentMcpToolUseEvent extends EventBase {
  type: "agent.mcp_tool_use";
  id: string;
  mcp_server_name: string;
  name: string;
  input: Record<string, unknown>;
  evaluated_permission?: "allow" | "ask" | "deny";
}

export interface AgentMcpToolResultEvent extends EventBase {
  type: "agent.mcp_tool_result";
  mcp_tool_use_id: string;
  content: string | ContentBlock[];
  is_error?: boolean;
}

export interface UserDefineOutcomeEvent extends EventBase {
  type: "user.define_outcome";
  /**
   * Server-minted on ingest, prefix `outc_`. Echoed back on the persisted
   * event so downstream `span.outcome_evaluation_*` events can name which
   * outcome they pertain to. AMA-spec compatible.
   */
  outcome_id?: string;
  description: string;
  /**
   * Rubric for the LLM-judge path. AMA accepts either inline text or a
   * pointer to an uploaded file.
   *
   * Back-compat: a bare string is treated as `{ type: "text", content }` —
   * old clients that pre-date this schema bump keep working.
   *
   * Mutually exclusive with `verifier`; at least one of the two is required.
   */
  rubric?: string | RubricSpec;
  /**
   * OMA superset over AMA: a deterministic / scriptable check. When set,
   * takes precedence over `rubric`. Wire shape mirrors @oma/eval-core
   * `RewardSpec` (script / verifiable / composite / reward_model). Typed
   * structurally here so api-types stays a leaf package.
   */
  verifier?: OutcomeVerifierSpec;
  max_iterations?: number; // default 3, max 20
}

/**
 * AMA outcome rubric union. The `file` variant resolves the rubric content
 * from the OMA Files API at outcome trigger time; the resolved text is
 * cached in session state so re-iteration doesn't re-fetch.
 */
export type RubricSpec =
  | { type: "text"; content: string }
  | { type: "file"; file_id: string };

/**
 * Wire shape of @oma/eval-core RewardSpec, restated here so api-types
 * stays a leaf (eval-core depends on api-types). Validation + dispatch
 * lives in eval-core; this type just keeps `user.define_outcome` typed
 * end-to-end.
 */
export interface OutcomeVerifierSpec {
  type: "script" | "verifiable" | "composite" | "reward_model";
  [key: string]: unknown;
}

/**
 * @deprecated Legacy spelling — emit `span.outcome_evaluation_end` instead.
 * Kept as a type alias so old persisted events parse, and rl/collector
 * keeps reading historical sessions. New emit sites use
 * `SpanOutcomeEvaluationEndEvent`.
 */
export interface OutcomeEvaluationEvent extends EventBase {
  type: "outcome.evaluation_end";
  result: "satisfied" | "needs_revision" | "max_iterations_reached" | "failed";
  iteration: number;
  feedback?: string;
}

export interface SessionErrorEvent extends EventBase {
  type: "session.error";
  error: string | {
    type: string;
    message: string;
    /** Official CMA: retrying | exhausted | terminal (legacy retryable/non_retryable kept). */
    retry_status?: "retrying" | "exhausted" | "terminal" | "retryable" | "non_retryable";
  };
}

/**
 * Non-fatal warning surfaced to the session event stream — distinct from
 * `session.error` (which implies the harness aborted). Used for things like
 * pre-session credential refresh failures that may degrade later tool calls
 * but don't block session start.
 */
export interface SessionWarningEvent extends EventBase {
  type: "session.warning";
  /** Short category for grouping in UI / metrics (e.g. "credential_refresh"). */
  source: string;
  /** Human-readable warning text shown in the console. */
  message: string;
  /** Optional structured detail for debugging (provider, vault, http status). */
  details?: Record<string, unknown>;
}

export interface SessionThreadCreatedEvent extends EventBase {
  type: "session.thread_created";
  session_thread_id: string;
  agent_id: string;
  agent_name: string;
}

export interface AgentThreadMessageEvent extends EventBase {
  type: "agent.thread_message";
  session_thread_id: string;
  content: ContentBlock[];
}

// Agent thread events (multi-agent; AMA BetaManagedAgentsAgentThreadMessage{Sent,Received}Event)
export interface AgentThreadMessageSentEvent extends EventBase {
  type: "agent.thread_message_sent";
  to_session_thread_id: string;
  to_agent_name?: string | null;
  content: ContentBlock[];
}

export interface AgentThreadMessageReceivedEvent extends EventBase {
  type: "agent.thread_message_received";
  from_session_thread_id: string;
  from_agent_name?: string | null;
  from_message_id?: string;
  content: ContentBlock[];
}

export interface AgentCompactionCoverage {
  session_thread_id: string;
  from_revision: number;
  from_index: number;
  through_revision: number;
  through_index: number;
  through_event_id: string;
  snapshot_revision: number;
  snapshot_index: number;
}

export interface AgentThreadContextCompactedEvent extends EventBase {
  type: "agent.thread_context_compacted";
  original_message_count: number;
  compacted_message_count: number;
  /**
   * The summary that REPLACES the compacted region in model context.
   * Persisted in the event so derive() doesn't recompute (recomputation
   * would produce different bytes each turn → cache busts).
   *
   * When present, eventsToMessages() (and any custom deriveModelContext)
   * MUST: drop all model-context events before this boundary, inject the
   * summary as a synthesized user message at the boundary, then expand
   * subsequent model-context events normally.
   *
   * Optional for backward compat: an event without `summary` is a pure
   * notification (UI signal), and derive falls back to "no compaction
   * happened" — i.e. it shows the full pre-boundary history. New events
   * emitted by the host harness always include `summary`.
   */
  summary?: ContentBlock[];
  /**
   * Optional: the seq range in the events table that this boundary
   * replaces. Helps with debug / replay. Not required for derive
   * (derive walks events forward from the boundary).
   */
  replaced_range?: { start_seq: number; end_seq: number };
  /** Why compaction fired. Telemetry only. */
  trigger?: "auto" | "manual";
  /** Token count before compaction (best-effort estimate). Telemetry only. */
  pre_tokens?: number;
  /** Context window boundary policy: "summary" (default) or "window_reset". */
  policy?: "summary" | "window_reset";
  /** Zero-based index of the new window started by this boundary (for window_reset). */
  window_index?: number;
  /** Canonical source-position range and thread provenance covered by this summary. */
  coverage?: AgentCompactionCoverage;
}

// Session events
export interface SessionRescheduledEvent extends EventBase {
  type: "session.status_rescheduled";
  reason?: string;
}

export interface SessionOutcomeEvaluatedEvent extends EventBase {
  type: "session.outcome_evaluated";
  outcome_id?: string;
  result: "satisfied" | "needs_revision" | "max_iterations_reached" | "failed" | "interrupted";
  iteration: number;
  feedback?: string;
  explanation?: string;
  usage?: { input_tokens: number; output_tokens: number };
  outcome_evaluation_start_id?: string;
}

export interface SessionThreadIdleEvent extends EventBase {
  type: "session.thread_idle";
  session_thread_id: string;
}

// Span events (observability)
export interface SpanModelRequestStartEvent extends EventBase {
  type: "span.model_request_start";
  model?: string;
}

/**
 * OMA extension (not in Anthropic's wire spec). Fires at the first chunk of a
 * model response, between span.model_request_start and span.model_request_end.
 * Lets the timeline split TTFT (start → first_token) from generation
 * (first_token → end). Pair via model_request_start_id, same as
 * span.model_request_end.
 */
export interface SpanModelFirstTokenEvent extends EventBase {
  type: "span.model_first_token";
  model?: string;
  model_request_start_id?: string;
}

export interface SpanModelRequestEndEvent extends EventBase {
  type: "span.model_request_end";
  model?: string;
  /** Event id of the matching span.model_request_start. Mirrors the
   *  Anthropic Managed Agents wire field — explicit pairing instead of
   *  positional/FIFO matching. Optional for backwards compat with older
   *  events written before this field landed. */
  model_request_start_id?: string;
  /** Upstream provider's response id (Anthropic's `msg_01...`, OpenAI's
   *  `chatcmpl-...`, etc.). Useful for tracing back to provider dashboards
   *  / logs when investigating a specific call. */
  provider_response_id?: string;
  model_usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  /** Why the model stopped: "stop" | "length" | "content-filter" | "tool-calls" | "error" | "aborted" | "other".
   *  Surfaces silent terminations (e.g. provider returns finish_reason="stop"
   *  with empty text mid-task) for debugging incomplete agent runs. */
  finish_reason?: string;
  /** Length of the final assistant text (may be 0 even when finish_reason="stop").
   *  Helps spot the case where the model claims to be done but emits no text. */
  final_text_length?: number;
  /** True if the model returned an error. Mirrors Anthropic's is_error wire field. */
  is_error?: boolean;
  /** Error message when is_error=true. Truncated to 500 chars. */
  error_message?: string;
  /** R2 key under FILES_BUCKET pointing to the persisted full
   *  request/response body for this provider call. Computable from
   *  session_id + this event's `id` at read time
   *  (`t/{tenant}/sessions/{sid}/llm/{event_id}.json`); surfaced here
   *  so consumers don't have to know the layout. Absent when the
   *  per-tenant or per-env LLM logging flag (LLM_LOGS_DISABLED=1) is
   *  off. Read via GET /v1/sessions/:id/llm-calls/:event_id. */
  body_r2_key?: string;
}

export interface SpanOutcomeEvaluationStartEvent extends EventBase {
  type: "span.outcome_evaluation_start";
  /** AMA-spec: which outcome this iteration belongs to. Optional for
   *  back-compat — pre-Phase-4 events lack it. */
  outcome_id?: string;
  /** 0-indexed revision counter. AMA: `0` = first evaluation, `1` = first
   *  re-evaluation after revision, etc. Pre-Phase-4 emitters used 1-indexed;
   *  consumers should treat both as monotonic counters when comparing. */
  iteration: number;
}

// Compaction summarize call — distinct span type so dashboards can attribute
// summarize cost separately from main-loop model calls. Same shape as
// SpanModelRequest{Start,End}.
export interface SpanCompactionSummarizeStartEvent extends EventBase {
  type: "span.compaction_summarize_start";
  model?: string;
}

export interface SpanCompactionSummarizeEndEvent extends EventBase {
  type: "span.compaction_summarize_end";
  model?: string;
  model_usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  finish_reason?: string;
  final_text_length?: number;
}

export interface SpanOutcomeEvaluationOngoingEvent extends EventBase {
  type: "span.outcome_evaluation_ongoing";
  /** AMA-spec: which outcome this heartbeat belongs to. Optional for
   *  back-compat. */
  outcome_id?: string;
  /** 0-indexed iteration this heartbeat belongs to. Optional — heartbeats
   *  may fire before the start span has the iteration cemented. */
  iteration?: number;
}

export interface SpanOutcomeEvaluationEndEvent extends EventBase {
  type: "span.outcome_evaluation_end";
  /** AMA-spec: matches the parent `span.outcome_evaluation_start.id`.
   *  Optional for back-compat. */
  outcome_evaluation_start_id?: string;
  /** AMA-spec: which outcome this verdict belongs to. Optional for
   *  back-compat. */
  outcome_id?: string;
  /**
   * Verdict enum, AMA-aligned (5 values):
   *   - `satisfied` — rubric met, session transitions to idle
   *   - `needs_revision` — agent gets the explanation back, starts a new
   *     iteration cycle
   *   - `max_iterations_reached` — terminal, no further evaluation cycles
   *   - `failed` — verifier threw / returned malformed score / rubric
   *     fundamentally doesn't match the task
   *   - `interrupted` — `user.interrupt` arrived mid-evaluation; only
   *     emitted if the matching `span.outcome_evaluation_start` had already
   *     fired
   */
  result:
    | "satisfied"
    | "needs_revision"
    | "max_iterations_reached"
    | "failed"
    | "interrupted";
  /** 0-indexed iteration this verdict applies to. */
  iteration: number;
  /** Human-readable rationale for the verdict. AMA names this
   *  `explanation`; pre-Phase-4 emitters used `feedback`. Both fields are
   *  populated on emit so old consumers keep working. */
  explanation?: string;
  /** @deprecated Use `explanation`. Kept on the wire for back-compat with
   *  consumers that haven't migrated. New emitters set both. */
  feedback?: string;
  /** AMA-spec grader token usage. Populated when the verifier reports it
   *  via `Score.metadata.usage` or by accumulating in-process LLM calls. */
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

// Tool-internal LLM calls made on behalf of a tool (e.g. web_fetch
// summarization or the auto-permission reviewer). Distinct from
// `span.model_request_*`, which track the main agent loop's model calls.
export interface AuxModelCallEvent extends EventBase {
  type: "aux.model_call";
  /** Resolved model identifier for the actual reviewer/tool-internal call. */
  model_id: string;
  /** Whether the call used the explicit aux model or the main-model fallback. */
  model_role?: "aux" | "main";
  /** What the aux model was used for. Extensible — first user is "web_summarize". */
  task: "web_summarize" | string;
  /** Tool-use event that triggered this aux call (for trajectory linking). */
  parent_tool_use_id?: string;
  duration_ms: number;
  tokens: { input: number; output: number; cache_read?: number };
  status: "ok" | "failed";
  error?: string;
}

// AMA-spec queued-input notifications. Queued turn inputs
// (user.message / user.tool_confirmation / user.custom_tool_result) are
// ordinary events rows with `processed_at = NULL` until drain promotes the
// same row/id. There is no separate pending queue and no GET /pending.
// These `system.*` frames let live consumers render an outbox section; the
// canonical source is the events list (seq is null while queued).
//
// Old SDK consumers don't filter on `system.*` so the new frames are
// silently ignored. New consumers (Console) listen for them to maintain
// a Map<event_id, queued event> client-side.
export interface SystemUserMessagePendingEvent extends EventBase {
  type: "system.user_message_pending";
  /** Mirrors data.id of the queued event. */
  event_id: string;
  /** Internal events.seq while queued (wire `seq` stays null until the
   *  same row is promoted by setting processed_at). */
  pending_seq: number;
  /** Wall-clock ms when the event hit the log. */
  enqueued_at: number;
  session_thread_id: string;
  /** The full canonical user.* event (so consumers that key on
   *  `user.message` can render content immediately). */
  event: SessionEvent;
}

export interface SystemUserMessagePromotedEvent extends EventBase {
  type: "system.user_message_promoted";
  /** Same event id that was queued — promotion never invents a new id. */
  event_id: string;
  /** Internal events.seq, now canonical because processed_at is set. */
  pending_seq?: number;
  /** Canonical events.seq assigned to the row (same row, now ingested). */
  seq?: number;
  /** ISO timestamp drain stamped on the same row. */
  processed_at: string;
  session_thread_id: string;
}

export type SessionEvent =
  | UserMessageEvent
  | UserInterruptEvent
  | UserToolConfirmationEvent
  | UserCustomToolResultEvent
  | UserToolResultEvent
  | UserDefineOutcomeEvent
  | AgentMessageEvent
  | AgentMessageStreamStartEvent
  | AgentMessageChunkEvent
  | AgentMessageStreamEndEvent
  | AgentThinkingStreamStartEvent
  | AgentThinkingChunkEvent
  | AgentThinkingStreamEndEvent
  | AgentToolUseInputStreamStartEvent
  | AgentToolUseInputChunkEvent
  | AgentToolUseInputStreamEndEvent
  | AgentThinkingEvent
  | AgentCustomToolUseEvent
  | AgentToolUseEvent
  | AgentToolResultEvent
  | AgentMcpToolUseEvent
  | AgentMcpToolResultEvent
  | AgentThreadMessageEvent
  | AgentThreadMessageSentEvent
  | AgentThreadMessageReceivedEvent
  | AgentThreadContextCompactedEvent
  | OutcomeEvaluationEvent
  | SessionRunningEvent
  | SessionRescheduledEvent
  | SessionTerminatedEvent
  | SessionStatusEvent
  | SessionErrorEvent
  | SessionWarningEvent
  | SessionOutcomeEvaluatedEvent
  | SessionThreadCreatedEvent
  | SessionThreadIdleEvent
  | SpanModelRequestStartEvent
  | SpanModelFirstTokenEvent
  | SpanModelRequestEndEvent
  | SpanOutcomeEvaluationStartEvent
  | SpanOutcomeEvaluationOngoingEvent
  | SpanOutcomeEvaluationEndEvent
  | SpanCompactionSummarizeStartEvent
  | SpanCompactionSummarizeEndEvent
  | AuxModelCallEvent
  | SystemUserMessagePendingEvent
  | SystemUserMessagePromotedEvent;

/**
 * Event types defined by Anthropic's Managed Agents spec — what their
 * official SDK's closed `BetaManagedAgentsStreamSessionEvents` discriminator
 * union accepts. Anything outside this set is an OMA extension and gated
 * behind `?include=chunks` on the session SSE endpoint so wire-compat
 * consumers (the official Anthropic SDK against an OMA server) get a clean
 * stream by default.
 *
 * Source of truth: `BetaManagedAgentsStreamSessionEvents` in
 * `anthropic-sdk-python` at
 * src/anthropic/types/beta/sessions/beta_managed_agents_stream_session_events.py.
 *
 * Includes `session.deleted` for forward-compat — Anthropic emits it but we
 * don't yet; when we add it the allowlist already covers it.
 */
export const SPEC_EVENT_TYPES: ReadonlySet<string> = new Set([
  // User events
  "user.message",
  "user.interrupt",
  "user.custom_tool_result",
  "user.tool_result",
  "user.tool_confirmation",
  "user.define_outcome",
  // Agent events
  "agent.message",
  "agent.thinking",
  "agent.tool_use",
  "agent.tool_result",
  "agent.mcp_tool_use",
  "agent.mcp_tool_result",
  "agent.custom_tool_use",
  "agent.thread_message_received",
  "agent.thread_message_sent",
  "agent.thread_context_compacted",
  // Session events
  "session.status_running",
  "session.status_idle",
  "session.status_rescheduled",
  "session.status_terminated",
  "session.error",
  "session.thread_created",
  "session.thread_status_running",
  "session.thread_status_idle",
  "session.thread_status_terminated",
  "session.thread_status_rescheduled",
  "session.deleted",
  // Span events
  "span.model_request_start",
  "span.model_request_end",
  "span.outcome_evaluation_start",
  "span.outcome_evaluation_end",
  "span.outcome_evaluation_ongoing",
]);

/** True when `type` is in {@link SPEC_EVENT_TYPES}. Use this on the SSE
 *  broadcast path to drop OMA extension events when the consumer hasn't
 *  opted into `?include=chunks`. */
export function isSpecEvent(type: string): boolean {
  return SPEC_EVENT_TYPES.has(type);
}

// --- Vault ---

export interface VaultConfig {
  id: string;
  name: string;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

// --- Credential ---

export interface CredentialAuth {
  type: "mcp_oauth" | "static_bearer" | "cap_cli";
  // mcp_oauth / static_bearer: match by MCP server URL
  mcp_server_url?: string;
  // mcp_oauth fields
  access_token?: string;
  refresh_token?: string;
  token_endpoint?: string;
  client_id?: string;
  client_secret?: string;
  expires_at?: string;           // ISO 8601, when access_token expires
  authorization_server?: string; // cached OAuth authorization server URL
  // static_bearer / cap_cli fields
  token?: string;
  // Provider tag: when set, the outbound proxy can request a token refresh
  // via the integrations gateway (which holds the secrets needed to mint a
  // fresh token — e.g. GitHub App private key). Used to support short-lived
  // upstream tokens (GitHub installation tokens, ~1hr TTL).
  provider?: "github" | "linear";
  // cap_cli: inject credential when sandbox traffic matches a registered
  // cap CLI spec (gh, aws, kubectl, …). The token is held in main worker
  // and injected by the outbound proxy at HTTPS time — never enters the
  // sandbox container's process env. Replaces the old `command_secret`
  // type which injected tokens directly into subprocess env (leaky).
  cli_id?: string;                 // matches a cap.builtinSpecs cli_id (e.g. "gh", "aws")
  extras?: Record<string, string>; // mode-specific extra fields (e.g. AWS access_key_id)
}

export interface CredentialConfig {
  id: string;
  vault_id: string;
  display_name: string;
  auth: CredentialAuth;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

// --- Memory Store ---

export interface MemoryStoreConfig {
  id: string;
  name: string;
  description?: string;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

export interface MemoryItem {
  id: string;
  store_id: string;
  path: string;
  content: string;
  content_sha256?: string;
  size_bytes: number;
  created_at: string;
  updated_at?: string;
}

export interface MemoryVersion {
  id: string;
  memory_id: string;
  store_id: string;
  operation: "created" | "modified" | "deleted";
  path: string;
  content?: string;
  content_sha256?: string;
  size_bytes?: number;
  actor?: { type: string; id: string };
  created_at: string;
  redacted?: boolean;
}

// --- File ---

export interface FileRecord {
  id: string;
  type?: "file";
  filename: string;
  media_type: string;
  size_bytes: number;
  scope_id?: string;
  downloadable?: boolean;
  created_at: string;
}

// --- Session Resource ---

export interface SessionResource {
  id: string;
  session_id: string;
  // `env` is the canonical name for environment-variable resources. The
  // legacy alias `env_secret` is still accepted on writes (so older API
  // clients keep working) but is normalized to `env` before persistence.
  // The rename was intentional: there is no application-level encryption
  // on these values today (only Cloudflare's at-rest layer), and the
  // "secret" suffix was overpromising — see the type=text + mask toggle
  // in the New Session UI for the matching change.
  type: "file" | "memory_store" | "github_repository" | "github_repo" | "env" | "env_secret";
  file_id?: string;
  memory_store_id?: string;
  url?: string;
  repo_url?: string;
  checkout?: { type?: string; name?: string; sha?: string };
  name?: string;
  // authorization_token and value are NEVER stored in resource metadata
  // They go to separate KV keys: secret:{sessionId}:{resourceId}
  credential_id?: string;
  mount_path?: string;
  /** Host filesystem path for a repository on a local ACP runtime (not cloned in cloud). */
  local_path?: string;
  access?: "read_write" | "read_only";
  /**
   * Per-attachment guidance the agent receives alongside the store's
   * description. Anthropic-aligned: capped at 4096 characters. Replaces
   * the legacy `prompt` field name (hard cutover, no shim).
   */
  instructions?: string;
  created_at: string;
}

// --- Stored Event ---

export interface StoredEvent {
  /** Canonical events.seq. NULL for queued turn inputs that have not been
   *  ingested yet (processed_at NULL); clients order those by arrival/ts
   *  and correlate by the embedded event id. */
  seq: number | null;
  type: string;
  data: string; // JSON-serialized SessionEvent
  ts: string;
}
