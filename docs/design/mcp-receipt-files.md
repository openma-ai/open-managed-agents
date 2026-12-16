# Session-Scoped MCP Receipt Files (`acp-sandbox`)

Issue: [#567](https://github.com/openma-ai/open-managed-agents/issues/567)

## Overview

OpenMA captures raw MCP `tools/call` responses at the shared control-plane MCP
gateway (`/v1/oma/mcp-proxy/:sessionId/:serverName`, after authorization and
Vault credential resolution) and exposes a read-only, session-scoped view under
`/oma/mcp-receipts/` for native ACP harnesses and Skills running inside
`acp-sandbox`.

This keeps control-plane credentials strictly outside the sandbox, preserves
JSON and SSE streaming/cancellation semantics, avoids depending on
harness-internal cache layouts (`tool-results/`), and keeps integration-specific
chunk/compression formats (such as `zlib-base64-v1`) out of core behind an
optional adapter seam.

## Lifetimes

| Path | Lifetime | Mutability | Purpose |
|---|---|---|---|
| `<workspaceRoot>/` (default `/workspace`) | Temporary working tree (checkpointed per workspace policy) | Read-write | Task working files |
| `/oma/mcp-receipts/` | Session-retained (persisted in session BlobStore and rehydrated across sandbox restarts) | Read-only (`0444` files / `403` on storage writes) | Original scrubbed MCP tool receipts and index |
| `/mnt/session/outputs/` | Published session artifacts | Write-to-publish | Final deliverables downloadable by the caller |

## Capability Discovery

Skills and native ACP harnesses can detect the runtime capability deterministically
without guessing directories:

1. **Process environment variables** (set via `SessionResourceFacts` / `reconcileSessionResourceEnvironment`):
   - `OMA_MCP_RECEIPTS_MODE`: `"files"` or `"message_only"`
   - `OMA_MCP_RECEIPTS_ADAPTERS`: comma-separated enabled optional adapter IDs (`""` in core)
   - When `OMA_MCP_RECEIPTS_MODE=files`:
     - `OMA_MCP_RECEIPTS_DIR=/oma/mcp-receipts`
     - `OMA_MCP_RECEIPTS_INDEX=/oma/mcp-receipts/index.json`
     - `OMA_MCP_RECEIPTS_CAPABILITIES=/oma/mcp-receipts/capabilities.json`
2. **Capabilities manifest** (`/oma/mcp-receipts/capabilities.json`, schema `openma.mcp_receipts.capabilities.v1`):
   Reports `mode`, `read_only`, `session_id`, `root_path`, `index_path`, `calls_dir`,
   `storage_api_path`, `inline_threshold_bytes`, `max_capture_bytes`, `adapters`, and `lifetimes`.
3. **Model-visible platform guidance** (`sessionResourceReminders`):
   Advertises either the `/oma/mcp-receipts/` layout and enabled adapters or
   explicit `mode: message_only` when receipt files are unavailable.

## File Layout

```text
/oma/mcp-receipts/
  capabilities.json
  index.json
  calls/
    <receipt_id>/
      meta.json       # Scrubbed attribution, arguments, transport, summary, state, paths, adapter_artifacts
      response.raw    # Scrubbed raw upstream response bytes (JSON or raw SSE wire stream)
      result.json     # Extracted JSON-RPC `result` object (present when valid JSON-RPC result)
      <adapter_file>  # Optional artifact written by a registered McpReceiptAdapter
```

## Receipt States

`receipt.state` is one of:

- `in_progress` — recorded before upstream dispatch; updated on finish/failure/cancel.
- `complete` — **reserved strictly** for calls whose full HTTP 2xx + JSON-RPC response was retrieved without truncation, transport error, cancellation, JSON-RPC error, or MCP `isError: true`.
- `partial` — response exceeded `max_capture_bytes`, stream failed after partial bytes, or SSE closed without a matching JSON-RPC response.
- `failed` — upstream HTTP non-2xx, transport failure before payload, JSON-RPC `error`, or MCP `result.isError === true`.
- `cancelled` — caller aborted or disconnected before completion.

## Attribution, Scrubbing, and Large-Result Offloading

- Each receipt attributes `tenant_id`, `session_id`, `execution_id`, `caller_kind`,
  `server_name`, `tool_name`, and `jsonrpc_id`, keeping `request.arguments`
  (`arguments_sha256`, `arguments_preview`), `output_summary`, and `adapter_artifacts`
  separately identifiable.
- HTTP authentication headers (`authorization`, `proxy-authorization`, `cookie`,
  `set-cookie`, `x-api-key`, `x-oma-*`, edge/secret headers) and presented/injected
  credentials (including OAuth-refreshed bearer tokens) are scrubbed before persistence.
- Every captured call sets `X-OMA-MCP-Receipt-{Id,State,Path,Meta-Path,Index-Path,Sha256,Offloaded}`
  HTTP headers and attaches `_meta["openma/mcp_receipt"]` on JSON-RPC `CallToolResult`s.
- When the caller advertises `X-OMA-MCP-Receipt-Capability: files` and a `complete`
  response exceeds `inline_threshold_bytes` (default `65536`), the inline
  `CallToolResult.content` is replaced with a concise summary and file locator while
  the full scrubbed response remains at `response.raw` / `result.json`.

## Read-Only Storage API & Sandbox Materialization

- Both Node (`packages/control-plane-node`) and Cloudflare (`apps/main`) expose the
  shared read-only File API at:
  `GET/HEAD /v1/oma/storage/sessions/:sessionId/objects/mcp-receipts[/*]`
  supporting `rclone-oma` `?prefix=` directory listings, `X-OMA-Size`, `X-OMA-Mod-Time`,
  `X-OMA-SHA256`, and HTTP `Range` requests, authorized by the attempt-scoped sandbox
  token and refusing all writes (`PUT`/`PATCH`/`POST`/`DELETE`) with `403`.
- For `acp-sandbox` providers without a read-only `rclone-oma` FUSE mount at
  `/oma/mcp-receipts`, `AcpSandboxHarness` hydrates prior session receipts on turn
  startup and runs an execution-scoped loopback mirror (`packages/acp-runtime/src/mcp-receipt-mirror.ts`)
  that syncs each call's scrubbed files from `/v1/oma/storage/...` atomically (`0444`)
  before completing the HTTP response to the ACP child.

## Optional Adapter Seam

Integration-specific chunking or compression codecs (e.g. `zlib-base64-v1`) are not
built into OpenMA core. Deployments may register custom `McpReceiptAdapter` instances
on `BlobMcpReceiptStore`; enabled adapter IDs are advertised automatically in
`capabilities.json` and `OMA_MCP_RECEIPTS_ADAPTERS`, and adapters may issue follow-up
MCP tool calls through the same authorized proxy connection without exposing credentials
to the sandbox.
