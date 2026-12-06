# ADR 0019: Control Plane ↔ Brain Decoupling, Unified Runtime Kernel, Uniform `SqlClient`, and Legacy Relay Retirement

**Status**: Accepted (2026-12-04)
**Owner**: @openma
**Tracking**: Follow-up to ADR 0018 (PR #641)
**Supersedes**: Legacy `RuntimeRoom` / `AcpProxyHarness` / `oma bridge` relay path
**Related**: [`0005-self-hosted-worker-runtime-resources.md`](./0005-self-hosted-worker-runtime-resources.md), [`0006-session-execution-authority.md`](./0006-session-execution-authority.md), [`0008-provider-environment-worker-installations.md`](./0008-provider-environment-worker-installations.md), [`0018-event-sourced-harness-projection-and-slot-runners.md`](./0018-event-sourced-harness-projection-and-slot-runners.md)

---

## Context

ADR 0018 established the Event Log as sole ground truth, lightweight projection indexes (`session_thread_projection`, `session_open_calls`), CC-style per-call tool concurrency, async sandbox tool parking, and a platform-neutral `SessionSlotRunner`. Three concrete engineering gaps remained across Node and Cloudflare:

1. **Hand-rolled concurrency, lease heartbeats, cancellation, and role assembly**:
   - `effect@3.22.1` was already pinned across workspace packages, yet slot scheduling, lease renewal heartbeats, backpressure, cancellation, and transient token coalescing still relied on manual `setTimeout` + `AbortController` + mutable `Map` state machines prone to renew-vs-settle races.
   - On Node, HTTP control-plane routes, Brain model execution, and Tool Worker execution lacked composable role boundaries (`OMA_ROLE=all|control-plane|brain|tool`).
2. **Leaked `D1Database` bindings & monolithic `SessionDO` helpers**:
   - `apps/main` and `packages/services` still passed bare `D1Database` instead of the uniform `SqlClient` port (`packages/sql-client`), obscuring parity across PostgreSQL, MySQL, D1, and DO SQLite (`CfDoSqlClient`).
   - `apps/agent/src/runtime/session-do.ts` carried inline stream broadcast callbacks and lacked a reusable `CfDoSqlClient`-backed hot projection cache.
3. **Legacy relay debt (~10,700 LOC)**:
   - Legacy `RuntimeRoom` DO, `AcpProxyHarness` (`acp-proxy-loop.ts`), `apps/main/src/routes/runtimes.ts`, and `oma bridge` duplicated execution transport already superseded by CMA Environment Work (ADR 0005 / ADR 0008).

---

## Decision

### 1. Unified Runtime Kernel & Brain Step Adapter

Introduce a platform-neutral runtime kernel in `@open-managed-agents/session-runtime-contract/runtime-kernel` and harness adapter in `@open-managed-agents/agent-harness/brain-step`:

- **Explicit service ports (`Context.Tag`) and typed domain errors (`Data.TaggedError`)**:
  - `SessionControlPlanePort`, `BrainStepExecutorPort`, `EphemeralFanoutPort`;
  - `ControlPlaneError`, `LeaseLostError`, `BrainStepError`, `BrainCancelledError`, `FanoutError`.
- **`RuntimeSlotRunner`**:
  - `Effect.Semaphore` enforces strict `maxSlots` backpressure;
  - `Queue.sliding(1)` coalesces bursty push-wake hints without unbounded queues;
  - Per-slot `Scope` + `Effect.forkScoped` runs the lease heartbeat fiber and **explicitly interrupts & joins the heartbeat fiber before `settleThreadClaim` executes**, structurally eliminating renew-vs-settle races;
  - `LeaseLostError` immediately interrupts the step fiber and aborts the bridged `AbortSignal`;
  - Wired into both Node (`NodeProjectionSlotRunner`) and Cloudflare (`RunnerHostDO`).
- **`CoalescingFanoutBuffer` (`EphemeralFanoutPort`)**:
  - Strict-FIFO transient delta coalescer (150ms default window, immediate flush on `*_end` boundaries and `Scope` exit) for remote Brain ↔ Control Plane deployments (e.g. split Node roles).
- **Clean Promise boundary (`runKernelEffect`)**:
  - Unwraps Effect `Exit`/`Cause` so `FiberFailure` never leaks across host APIs.

### 2. Uniform `SqlClient` & Composable Node Roles (`OMA_ROLE`)

- Brand all five SQL adapters (`CfD1SqlClient`, `CfDoSqlClient`, `BetterSqlite3SqlClient`, `PostgresSqlClient`, `Mysql2SqlClient`) with `SQL_CLIENT_BRAND` / `isSqlClient` and migrate `apps/main` and `packages/services` from bare `D1Database` to `resolveTenantSql` / `SqlClient`.
- Compose Node control-plane HTTP, Brain runner, Tool worker, and scheduler via Effect `Layer`s selected by `OMA_ROLE=all|control-plane|brain|tool` (`packages/control-plane-node/src/lib/node-role-layers.ts`, `apps/main-node`), preserving single-process `OMA_ROLE=all` self-hosting while enabling independent horizontal scaling and LIFO rollback on startup failure.

### 3. Cloudflare Architecture: `SessionDO` Control Plane + 3-Plane Tool Hold + Optional Stateless `HOST_BRAIN_QUEUE`

We maintain strict **1 DO = 1 Session (`SessionDO`)** isolation while making **both** tool waits and ultra-long LLM thinking/streaming zero-hold on `SessionDO`:

1. **Rejected — Hand-rolled multi-session sharded DOs (`TenantShardDO`) with custom auto-scaling & cold/hot tiering**:
   - Building custom 6D shard routing, directory DOs, fan-out listing, and cold-session eviction/hydration trades away Durable Objects' native simplicity, per-session 128 MB heap isolation, per-session 10 GB SQLite ceiling, and 6-connection exclusivity just to chase <0.05% of LLM token spend.
2. **Evolved — Replacing Naive 150ms Queue Delta-Pushing with Adaptive Coalesced `HOST_BRAIN_QUEUE` (`max_batch_size: 1`)**:
   - Naive 150ms token-delta pushing over 15s of chat produced ~100 DO RPCs/turn (~`$183/mo` @ 10M turns), saving little on short interactive turns while adding complexity.
   - However, real agent workloads are heavily dominated by **ultra-long thinking / reasoning turns (60s–300s+)**. With **adaptive coalescing** in `CoalescingFanoutBuffer` (`packages/session-runtime-contract/src/runtime-kernel.ts`) + `apps/agent/src/runtime/cf-host-brain-queue.ts`:
     - **`thinking_delta` window = 1000ms**, **`message_delta` window = 250ms**, **0 DO RPCs during silent TTFT/reasoning**, and **skip-deltas when no WebSocket/hook subscribers are connected** (with a 5s probe in case a Console viewer joins mid-turn).
     - `SessionDO` serves purely as the Control Plane (`/prepare`, `/deltas`, `/host-tool`, `/steer`, `/commit` via `apps/agent/src/runtime/session-do-brain-bridge.ts`) while the stateless Queue Consumer (`HOST_BRAIN_QUEUE`, configured with **`max_batch_size: 1`** so one 5-min reasoning turn never blocks or retries unrelated sessions) holds the upstream LLM HTTP stream at **$0 DO Duration** (paying only ~$0.02/M CPU ms + infrequent coalesced RPCs).
     - **Result**: ~57%–64% cheaper even on 15s interactive chat (`~$9–10/M` calls vs `$23.44/M` in-DO) and **85%–98% cheaper on 120s–300s ultra-long thinking**. Zero-config deployments where `HOST_BRAIN_QUEUE` is unbound (and non-Pi harnesses such as `acp-sandbox`) seamlessly fall back to in-DO execution.

Instead, **1 DO = 1 Session (`SessionDO`) + 3-Plane Async Tool Hold** is the pragmatic 80/20 sweet spot:
- **Implemented 3-plane tool execution split (ADR 0018 + ADR 0019)**: `ToolRequestDispatcher` durably persists calls to `managed_tool_requests` across SQLite/D1, PostgreSQL, and MySQL and parks the **model turn** (`parkAfterEnqueue: true`), fixing model-step timeouts, enabling per-call concurrency and crash recovery, and enabling independent `OMA_ROLE=tool` workers on Node. On Cloudflare, `SessionToolDispatchController` routes parked tool calls across three execution planes so `SessionDO` incurs **0 DO hold time** during tool waits:
  1. **`sandbox_local` (`bash`, `read`, `write`, `edit`, `glob`, `grep` only)**: launched inside the sandbox container via the existing ACP work binary (`OPENMA_WORK_MODE=tool-worker`), pulling strictly allowlisted `sandbox_local` requests from `/v1/oma/sessions/:sessionId/tool-requests/{claim,heartbeat,complete}` using a sealed `oma_tw_v1.` session bearer gated by `oma-sandbox` (`handleOpenmaControlPlaneRequest` 6-segment rule) — Vault credentials never enter the sandbox.
  2. **`host_io` (`web_search`, `web_fetch`, `codemode`, `mcp_invoke`, `mcp__*`)**: never enter or route through the sandbox container; enqueued to the stateless Cloudflare Worker Queue consumer (`HOST_TOOL_QUEUE`, CPU-only billing, 15 min wall-clock budget) which publishes canonical `user.tool_result` receipts back to `SessionDO` (`/event`), waking `SessionDO` via `/__internal/tool-requests/wake` if non-`host_io` queued work remains (falling back locally on `SessionDO` when `HOST_TOOL_QUEUE` is unbound).
  3. **`session_local` (`schedule*`, `browser_*`, `call_agent_*`, `general_subagent`, `acp_install`, unknown tools)**: execute locally on `SessionDO`.
- **Steady-state DO Duration**: with `HOST_TOOL_QUEUE`, sandbox pull workers, and optional `HOST_BRAIN_QUEUE` active, `SessionDO` incurs **near-zero active DO Duration** during both tool waits and 60s–300s LLM reasoning/streaming turns, capturing 85%–98% DO savings on long-thinking workloads while preserving 1-Session-1-DO isolation and zero-config fallback.
- Extract modular helpers (`apps/agent/src/runtime/session-do-control-plane.ts`: `SessionDoProjectionCache` over `CfDoSqlClient`, `createSessionDoStreamMethods`, and `replayTransientDeltaFrames`; `apps/agent/src/runtime/session-do-brain-bridge.ts`: DO↔Brain bridge and shared prompt/pending-call helpers), keeping `session-do.ts` under CI ratchets with **zero new DO migrations**.

### 4. Retire Legacy Relay Stack

- Remove `RuntimeRoom` DO (recording `{ "tag": "v6", "deleted_classes": ["RuntimeRoom"] }` in `apps/main/wrangler.jsonc`), `apps/main/src/routes/runtimes.ts`, `apps/agent/src/runtime/runtime-room-relay.ts`, `packages/agent-harness/src/acp-proxy-loop.ts`, `packages/cli/src/bridge/`, and legacy bridge tests (net **-10,700+ LOC**).

---

## Consequences

### Positive
- **Cleaner, race-free runtime kernel** shared across Node (`all` and split roles) and Cloudflare (`RunnerHostDO`).
- **True storage parity** across PostgreSQL, MySQL, Cloudflare D1, and Cloudflare DO SQLite via branded `SqlClient`.
- **Zero over-engineering on Cloudflare**: retains 1-DO-per-session isolation and zero-migration simplicity while setting up the 80/20 cost reduction from Async Sandbox Tool Hold once the Cloudflare `managed_tool_requests` drain moves out of `SessionDO`.
- **Much smaller codebase and attack surface** after retiring `RuntimeRoom`, `acp-proxy`, and `oma bridge`.

### Trade-offs
- **Per-session DO Duration & Zero-Config Fallback**: with `HOST_TOOL_QUEUE`, `OPENMA_WORK_MODE=tool-worker`, and `HOST_BRAIN_QUEUE` (`max_batch_size: 1`), `SessionDO` acts strictly as the control plane during both LLM reasoning and tool execution (incurring only short RPCs for `/prepare`, adaptive coalesced `/deltas`, and `/commit`). When `HOST_BRAIN_QUEUE` or `HOST_TOOL_QUEUE` is unbound, `SessionDO` falls back cleanly to local execution without breaking single-config deploys.
- **Breaking removal of legacy `oma bridge` / `RuntimeRoom`**: superseded by CMA Environment Work (`ADR 0005` / `ADR 0008`), recorded via `@openma/cli` changeset.
