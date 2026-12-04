# ADR 0019: Control Plane ↔ Brain Decoupling, Unified Runtime Kernel, and Tenant-Scoped Multi-Session Shard DOs

**Status**: Accepted (2026-12-04)
**Owner**: @openma
**Tracking**: Follow-up to ADR 0018 (PR #641)
**Supersedes**: Legacy `RuntimeRoom` / `AcpProxyHarness` / `oma bridge` relay path
**Related**: [`0005-self-hosted-worker-runtime-resources.md`](./0005-self-hosted-worker-runtime-resources.md), [`0006-session-execution-authority.md`](./0006-session-execution-authority.md), [`0008-provider-environment-worker-installations.md`](./0008-provider-environment-worker-installations.md), [`0018-event-sourced-harness-projection-and-slot-runners.md`](./0018-event-sourced-harness-projection-and-slot-runners.md)

---

## Context

ADR 0018 established the Event Log as sole ground truth, lightweight projection indexes (`session_thread_projection`, `session_open_calls`), CC-style per-call tool concurrency, and a platform-neutral `SessionSlotRunner`. Three structural bottlenecks remained across Cloudflare and Node:

1. **1-Session-1-DO cost & coupling on Cloudflare vs composable roles on Node**:
   - Historically, Cloudflare `SessionDO` (`apps/agent/src/runtime/session-do.ts`, >8,100 LOC) bound **1 Session = 1 Durable Object** because its legacy tables (`cf_agents_state`, `threads`, `background_tasks`) had no `session_id` scoping and held synchronous sandbox tool waits open inside each per-session DO. Under 1-Session-1-DO, every active session independently burns a full 128 MB DO Duration allocation (`$12.50 / million GB-s` = `$1.5625 / million active seconds`), scaling linearly to ~$704/month at 10M turns (45s/turn).
   - Naively pushing LLM streaming out of 1-Session-1-DO into an asynchronous Queue Consumer Worker and calling back into the DO every 150ms eliminates DO Duration, **but introduces two hidden penalties**:
     1. **DO Request amplification**: 15s streaming at 150ms coalescing = ~100 DO RPCs/turn → **1.04 billion DO requests at 10M turns = `$156/month`**, plus Queue ops (`$24/month`), totaling ~$183/month;
     2. **Context I/O amplification**: every stateless turn re-reads and re-serializes the full conversation context across process boundaries and double-hops every streamed token chunk.
   - By contrast, Cloudflare bills Durable Objects **$0 for CPU time** (whereas Workers bill `$0.02 / million CPU ms` = `$20 / million CPU seconds`, 12.8× more per active second) and **shares wall-clock Duration across all concurrent requests inside one DO instance**: a single DO running 24×7 for an entire month consumes at most `324,000 GB-s` (`$0` inside the 400k free tier, or `$4.05/month` cap per saturated shard).
   - On Node, HTTP control-plane routes, Brain model execution, and Tool Worker execution needed composable role boundaries (`all` vs split `control-plane` / `brain` / `tool` processes).
2. **Hand-rolled concurrency, heartbeats, cancellation, and delta fanout**:
   - `effect@3.22.1` is pinned across the workspace, yet slot scheduling, lease heartbeats, backpressure, cancellation, and transient token streaming still relied on manual `setTimeout` + `AbortController` + mutable `Map` state machines.
3. **Leaked D1 bindings and legacy relay debt**:
   - `apps/main` still passed raw `D1Database` across handlers and helpers instead of the uniform `SqlClient` port (`packages/sql-client/src/ports.ts`).
   - Legacy `RuntimeRoom` DO, `AcpProxyHarness` (`acp-proxy-loop.ts`), and `oma bridge` duplicated execution transport already superseded by CMA Environment Work (ADR 0005 / ADR 0008).

---

## Decision

### 1. Three-Plane Decoupling Behind Typed Service Ports (`Context.Tag` / `Layer`)

Every runtime host composes decoupled Control, Brain, and Tool planes using typed service contracts and `Data.TaggedError` domain failures in `@open-managed-agents/session-runtime-contract/runtime-kernel`:

1. **Control Plane (`SessionControlPlanePort` + `SessionWorkDispatcherPort`)**:
   - Owns committed Event Log appends, `SessionProjectionState` projection updates, fenced execution claims (`claimReadyThreads` / `renewThreadClaim` / `settleThreadClaim`), and non-blocking work dispatch signals.
2. **Brain Plane (`BrainStepExecutorPort` + `@open-managed-agents/agent-harness/brain-step`)**:
   - Bounded single-step turn executor. Claims a fenced `(workspaceId, sessionId, threadId)` step, executes one bounded model/outcome/compaction step (hard 5-minute single-LLM timeout), emits transient token/thinking/tool-input deltas through `EphemeralFanoutPort` (local WS direct push in `TenantShardDO`, or 150ms coalesced fanout when running across remote boundaries), commits canonical events & tool dispatches, and **parks immediately** when sandbox tools or client confirmations are open.
3. **Tool Plane (`ToolRequestWorker` / `SqlToolRequestStore`)**:
   - Asynchronous sandbox/host tool execution with CC-style per-call concurrency (`read_only` / `exclusive` / `resource_key`). Long sandbox tools run asynchronously while the session stays parked (`parked_worker` / zero active slot / zero hot RAM held) and post `user.tool_result` receipts back to wake the next Brain step.

### 2. Unified Runtime Kernel (`@open-managed-agents/session-runtime-contract/runtime-kernel`)

- **Typed errors (`Data.TaggedError`)**: `ControlPlaneError`, `LeaseLostError`, `BrainStepError`, `BrainCancelledError`, `FanoutError`.
- **`RuntimeSlotRunner`**: Replaces manual concurrency & timer orchestration with Effect primitives:
  - `Effect.Semaphore` enforces strict `maxSlots` backpressure.
  - `Queue.sliding(1)` coalesces push-wake signals with zero unbounded memory growth.
  - Per-slot `Scope` + `Effect.forkScoped` + `Schedule.spaced` runs the lease heartbeat fiber and guarantees heartbeat fiber interruption & join **before** `settleThreadClaim` executes (structurally eliminating renew-vs-settle races).
  - `LeaseLostError` immediately interrupts the step fiber and flips the bridged `AbortSignal` so in-flight HTTP/LLM/sandbox requests terminate cleanly.
  - Supports continuous `runLoop` (Node), bounded `drainOnce` (Cloudflare `TenantShardDO` / `RunnerHostDO` / Vercel), and direct `executeClaim` (remote Queue/Worker dispatch).
- **`CoalescingFanoutBuffer` (`EphemeralFanoutPort`)**:
  - Strict FIFO transient delta coalescer for remote Brain↔Control Plane topologies (coalesces consecutive `*_delta` frames over 150ms, flushes immediately on `*_end` and `Scope` exit).
- **Promise Boundary (`runKernelEffect`)**:
  - Public host boundaries unwrap Effect `Exit` / `Cause` so `FiberFailure` never leaks across Promise APIs.

### 3. Uniform `SqlClient` & Composable Node Roles (`OMA_ROLE`)

- `apps/main` and `packages/services` replace bare `D1Database` parameters with `SqlClient` (`packages/sql-client`, branded via `SQL_CLIENT_BRAND` / `isSqlClient` across all 5 adapters: `CfD1`, `CfDo`, `BetterSqlite3`, `Postgres`, `Mysql2`).
- `packages/control-plane-node` and `apps/main-node` compose Control Plane HTTP, Brain Runner, and Tool Worker via Effect `Layer`s selected by `OMA_ROLE=all|control-plane|brain|tool` with LIFO rollback on startup failure.

### 4. Tenant-Scoped Multi-Session `TenantShardDO` + Async Sandbox Tool Hold on Cloudflare

On Cloudflare, rather than forcing 1-Session-1-DO or paying Queue + 150ms DO Request amplification, we introduce **`TenantShardDO`** (`apps/agent/src/runtime/tenant-shard-do.ts`, bound as `TENANT_SHARD_DO` alongside legacy `SessionDO` for zero-downtime migration):

- **Single-tenant isolation (`1 DO <= 1 Tenant`) with precision 6D auto-scaling (`@open-managed-agents/session-runtime-contract/tenant-sharding`)**:
  - **Hard invariant**: one `TenantShardDO` instance strictly serves **at most one tenant** (`${workspaceId}#<index>`), permanently binding its `workspace_id` in DO SQLite on first touch and rejecting any cross-tenant request with HTTP `403`.
  - **6-Dimensional Precision Auto-Scaling (`evaluateShardPressure` / `allocateTenantShard`)**: directory shard `${workspaceId}#0` tracks live 6D pressure across `activeSessions` (32), `inFlightSlots` (8), `sqliteBytes` (2 GiB soft / 6 GiB hard seal below 10 GiB DO cap), `hotCacheBytes` (24 MiB inside 32 MiB LRU / 128 MiB DO RAM), `totalSessions` (500), and `websocketCount` (256):
    1. **Low traffic (`pressure < 0.75`) → First-Fit Packing**: packs sessions onto the lowest-index open shard (`#0` first), so small tenants stay on 1 DO and higher-index shards automatically drain and hibernate at `$0` Duration (**natural scale-to-zero**).
    2. **Elevated burst (`0.75 <= pressure < 1.0`) → Least-Loaded Spread**: spreads bursts smoothly across open shards with headroom to prevent hot-shard queuing.
    3. **Saturated (`pressure >= 1.0`) → Unbounded Auto Scale-Out**: mints `${workspaceId}#(maxIndex + 1)` with no static cap, plus 70% hysteresis (`reopenWatermark`) to prevent open/saturated flapping and permanent `"draining"` seal at 6 GiB SQLite.
  - **Zero-migration birth pinning**: each session permanently retains its birth `shardKey` (`x-oma-shard-key` / `pinnedShardKey`, validated against `${workspaceId}#`), so auto-scaling from `1 -> 2 -> ... -> N` shards never moves or orphans existing sessions.
- **Node-identical multi-session SQLite over `CfDoSqlClient`**:
  - Runs the exact same `SqlSessionProjectionStore`, `SqlToolRequestStore`, and `managed_session_events` (strict per-session monotonic `event_seq`) used on Node PG/MySQL/SQLite — eliminating CF-only shadow tables while preserving the Rebuildability Invariant.
- **Native per-session Hibernatable WebSockets (`session:<sessionId>` tags)**:
  - `ctx.acceptWebSocket(ws, ["tenant:" + workspaceId, "session:" + sessionId, ...])` fans out live events and transient token chunks in O(1) strictly to that session's sockets with **$0 outgoing WS cost**, **0 cross-DO delta RPCs**, and **$0 idle hibernation cost**.
- **In-place multiplexed `RuntimeSlotRunner` + bounded `TenantHotCache` + Async Sandbox Tool Hold**:
  - Concurrent active LLM turns within a tenant share one 128 MB DO duration budget (capping per-shard cost at `$0–$4.05/month`, or ~$35/month across 8 saturated shards even at 10M turns/month — **-95% vs legacy 1-Session-1-DO** and **-81% vs 150ms Queue Worker**), with **zero cross-process context I/O amplification**.
  - `TenantHotCache` enforces a strict byte-budget LRU (default 32 MiB inside 128 MiB DO RAM) and immediately evicts a session when it parks on an asynchronous sandbox tool (`parked_worker`) or client action (`requires_action`).
  - `alarm()` caps fallback concurrency (`alarmMaxSlots = 4`) to stay safely under Cloudflare's 6 simultaneous outbound connections per invocation limit.
  - Legacy `SessionDO` receives extracted control-plane helpers (`session-do-control-plane.ts`, zero-cold-start `/__internal/transient-deltas` fast path, optional `SESSION_WORK_QUEUE` consumer `cf-work-queue-consumer.ts`) for backwards compatibility during incremental rollout.

### 5. Retire Legacy Relay Stack

- Remove `RuntimeRoom` DO (recording `{ "tag": "v6", "deleted_classes": ["RuntimeRoom"] }` in `apps/main/wrangler.jsonc`), `apps/agent/src/runtime/runtime-room-relay.ts`, `AcpProxyHarness` (`packages/agent-harness/src/acp-proxy-loop.ts`), `apps/main/src/routes/runtimes.ts`, and `oma bridge` CLI subcommands.

---

## Consequences

### Positive
- **Up to 95% Cloudflare compute cost reduction with zero I/O amplification**: Tenant-scoped `TenantShardDO` + Async Sandbox Tool Hold amortizes DO wall-clock duration across concurrent sessions, caps cost per active tenant shard at `$0–$4.05/month`, leverages DO's `$0` CPU billing, and eliminates both Queue ops and 150ms cross-DO delta RPC fees.
- **Full storage & runtime convergence between Cloudflare and Node**: Both targets run identical `SqlClient`, `SqlSessionProjectionStore`, `SqlToolRequestStore`, and `RuntimeSlotRunner` primitives.
- **Hard tenant blast-radius isolation**: SQLite storage, 128 MB heap, WebSockets, and concurrency slots are strictly isolated per tenant.
- **Smaller maintenance surface**: Net removal of >10k LOC from retiring `RuntimeRoom`, `acp-proxy`, and `oma bridge`.

### Trade-offs & Mitigations
- **128 MB RAM & 10 GB SQLite ceiling per shard**: Mitigated by `TenantHotCache` byte-budget LRU (32 MiB cap), immediate eviction during sandbox tool Hold, thin stateless Worker upload path streaming large binary attachments straight to R2, and elastic `OMA_TENANT_DO_SUBSHARDS` for high-volume tenants.
- **6 simultaneous outbound connections per Cloudflare invocation**: Normal push-driven requests each carry their own 6-connection budget; `TenantShardDO.alarm()` caps fallback slot fanout at `4`.
- **Breaking removal of legacy `oma bridge` / `RuntimeRoom`**: Superseded by CMA Environment Work (`ADR 0005` / `ADR 0008`); documented in release notes and changeset.
