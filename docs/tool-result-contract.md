# Shared Tool-Result Contract & Unified Broadcast Writeback Port

> Authoritative specification for issues **#412** and **#413**.
> Canonical implementation: [`packages/session-runtime-contract/src/tool-result.ts`](../packages/session-runtime-contract/src/tool-result.ts) (re-exported from `@open-managed-agents/session-runtime-contract`, `@open-managed-agents/session-runtime-contract/tool-result`, and `@open-managed-agents/agent-harness`).

## Lock & Host Divergence Rule

There is **one** shared tool-result contract, **one** error/exception classifier, and **one** unified `HarnessBroadcastPort` (`HarnessRuntime.broadcast`) writeback path across Cloudflare (`apps/agent`) and Node (`packages/control-plane-node`).

- **Only Triggers and Storage Adapters may differ between Cloudflare and Node.**
- Hosts **must not** hand-construct `agent.tool_result` or `agent.mcp_tool_result` literals, define host-local content normalizers, or diverge on error, deny, custom-tool, or interrupted-call semantics.
- Every tool-result emission — in-loop harness execution, `user.tool_confirmation` (`allow` / `deny`), durable worker `user.tool_result` materialization, and interrupted-call closure — routes through the shared helpers over `HarnessBroadcastPort` (`HarnessRuntime.broadcast`).

---

## Wire Event Contract

| Tool family / source | Pairing call event | Canonical model-facing result event | Correlation key | `content` shape | `is_error` rule |
|---|---|---|---|---|---|
| Built-in tool (`bash`, `read`, `write`, `edit`, `glob`, `grep`, `web_fetch`, `web_search`, `codemode`, `mcp_invoke`, `call_agent_*`) | `agent.tool_use` | `agent.tool_result` | `tool_use_id` | `ContentBlock[]` (wire snake_case) | `true` only on failure; **omitted** on success |
| MCP tool (`mcp_*` except `mcp_invoke`) | `agent.mcp_tool_use` | `agent.mcp_tool_result` | `mcp_tool_use_id` | `ContentBlock[]` (wire snake_case) | `true` only on failure; **omitted** on success |
| Custom tool (`user.custom_tool_result`) | `agent.custom_tool_use` | Projected `agent.tool_result` (transcript-only in model history; no extra public `agent.tool_result` event) | `tool_use_id` (`= custom_tool_use_id`) | `ContentBlock[]` (preserves images/documents) | Preserves `is_error: true`; omitted on success |
| `always_ask` confirmation (`user.tool_confirmation`) | `agent.tool_use` or `agent.mcp_tool_use` | Same family as pairing call (`agent.tool_result` or `agent.mcp_tool_result`) | `tool_use_id` or `mcp_tool_use_id` | `ContentBlock[]` | Omitted on allow-success; `true` on allow-failure or `deny` |
| Durable worker receipt (`user.tool_result`) | `agent.tool_use` or `agent.mcp_tool_use` | Materialized `agent.tool_result` or `agent.mcp_tool_result` | `tool_use_id` or `mcp_tool_use_id` | `ContentBlock[]` | Preserves `is_error: true` (and `dispatched_unknown` warning); omitted on success |

Additional invariants:

- **`parent_event_id`**: defaults to the pairing tool-use ID on wire events (`buildToolResultEvent`). Public CMA HTTP responses strip internal-only fields through `toSessionEventResponse`.
- **`session_thread_id`**: omitted for `"sthr_primary"`; preserved verbatim on non-primary child threads.
- **Content normalization**: `toToolResultWireContentBlocks` / `toToolResultDomainContentBlocks` / `normalizeToolResultContentBlocks` handle plain strings, `undefined`, flat Pi/MCP image blocks (`{ type: "image", data, mimeType }`), nested snake_case/camelCase `image`/`document` blocks, MCP `{ content, structuredContent }` payloads, and JSON fallback identically on Cloudflare and Node.

---

## Error, Exception & Settlement Classification

All tool execution and settlement branches are classified centrally by `classifyToolExecutionError` and the shared emitters:

| Branch / condition | Behavior | `is_error` | Public / wire payload |
|---|---|---|---|
| Built-in or MCP success | Emit canonical result via `HarnessBroadcastPort` | omitted | Normalized `ContentBlock[]` |
| `ToolFailureError` | Emit canonical error result; preserve model-facing message verbatim (#359) | `true` | `[{ type: "text", text: error.message }]` |
| Unexpected throw inside tool | Emit canonical error result; **never** convert to a silent success string (#359) | `true` | `[{ type: "text", text: formatModelFacingToolError(error) }]` |
| `dispatched_unknown` (side-effecting dispatch loss / expired lease) | Emit `session.warning` (`source: "tool_outcome_unknown"`, deduplicated) + canonical error result; requires explicit user authorization for retry | `true` | `DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT` |
| `user.tool_confirmation` (`deny`) | Emit canonical error result in matching family (`builtin` or `mcp`) via `emitDeniedToolConfirmation` | `true` | `[{ type: "text", text: "Denied: <deny_message or DEFAULT_TOOL_DENY_MESSAGE>" }]` |
| Pending confirmation or durable worker enqueue (`pending: true`) | Park the turn (`requires_action` / worker wait); emit **no** premature tool result | n/a | No `agent.*_tool_result` emitted |
| Fence lost / lease stolen (`SessionExecutionLostError`, `ExecutionFenceLostError`) or aborted signal | **Rethrow / drop** — never convert into a settled tool result and never append/broadcast stale output | n/a | Zero events emitted |
| Interrupted / orphaned unpaired tool use | Close with shared placeholder via `buildInterruptedToolResultEvent` / `emitInterruptedToolResult` | `true` | `INTERRUPTED_TOOL_RESULT_TEXT` (`UNKNOWN_TOOL_RESULT_TEXT`) |
| Duplicate / late settle for an already-answered `tool_use_id` | Idempotent no-op — **no** second tool result emitted | n/a | Zero duplicate `agent.*_tool_result` events |
| Unexecutable / missing confirmed tool | Emit canonical error result (`Confirmed tool <name> is not executable`) | `true` | `[{ type: "text", text: "Confirmed tool <name> is not executable" }]` |

---

## Unified Broadcast Writeback Port (`HarnessBroadcastPort`)

Every host adapts its storage + fan-out boundary to `HarnessBroadcastPort`:

- **Cloudflare (`apps/agent`)**: `createSessionDoBroadcastPort` in `apps/agent/src/runtime/session-host/turn-executor.ts` enforces the active `SessionExecutionFence`, appends to `HistoryStore`, broadcasts to subscribers, fans out to event hooks, and meters model span usage. Both in-loop turns (`processSessionDoUserMessage`) and settle paths (`applySessionDoToolConfirmation`, `executeConfirmedToolDispatch`, `acceptToolResultEvent`, `prepareSessionDoAcceptedTurnBatch`, `closeSessionDoToolUsesAfterInterrupt`, `settleSessionDoInterruptedRunnerActions`) write through it.
- **Node (`packages/control-plane-node`)**: `ManagedNodeHarnessRuntime` implements `HarnessRuntime` (and therefore `HarnessBroadcastPort`) directly. Both in-loop turns (`PiHarness`) and settle paths in `DefaultNodeManagedSessionRunner` (`user.tool_result` materialization, `user.tool_confirmation` allow/deny) write through `runtime.broadcast` via the shared emitters in `@open-managed-agents/session-runtime-contract/tool-result`.
