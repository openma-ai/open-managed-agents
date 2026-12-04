# ADR 0019: Control Plane ↔ Stateless Brain Decoupling, Effect.js Runtime Kernel, and 0-Hold Cloudflare Durable Objects

**Status**: Accepted (2026-12-04)
**Owner**: @openma
**Tracking**: Follow-up to ADR 0018 (PR #641)
**Supersedes**: Legacy `RuntimeRoom` / `AcpProxyHarness` / `oma bridge` relay path
**Related**: [`0005-self-hosted-worker-runtime-resources.md`](./0005-self-hosted-worker-runtime-resources.md), [`0006-session-execution-authority.md`](./0006-session-execution-authority.md), [`0008-provider-environment-worker-installations.md`](./0008-provider-environment-worker-installations.md), [`0018-event-sourced-harness-projection-and-slot-runners.md`](./0018-event-sourced-harness-projection-and-slot-runners.md)

---

## Context

ADR 0018 established the Event Log as sole ground truth, lightweight projection indexes (`session_thread_projection`, `session_open_calls`), CC-style per-call tool concurrency, and a platform-neutral `SessionSlotRunner`. Three structural bottlenecks remain across Cloudflare and Node:

1. **Control Plane and Brain/Tool execution remain coupled in-process**:
   - On Cloudflare, `SessionDO` (`apps/agent/src/runtime/session-do.ts`, >8,100 LOC) holds LLM streaming (`PiHarness`) and durable tool drains (`SessionToolDispatchController`) open inside the Durable Object via `keepAliveWhile()` and `ctx.waitUntil()`. Because Cloudflare bills Durable Object wall-clock duration at fixed 128 MB ($12.50 / million GB-s), holding a DO awake across 10–60s LLM/tool waits accounts for 85–97% of Cloudflare compute cost at scale, while stateless Workers and Queue Consumers bill $0 for I/O wait time.
   - On Node, HTTP control-plane routes, Brain model execution, and Tool Worker execution share ad-hoc `Promise` / `AbortController` wiring without composable role boundaries (`all` vs split `control-plane` / `brain` / `tool` processes).
2. **Hand-rolled concurrency, heartbeats, cancellation, and delta fanout**:
   - `effect@3.22.1` is already pinned across five workspace packages (`sql-client`, `session-runtime-sql`, `managed-runtime-sandbox`, `control-plane-node`, `apps/matter`), yet slot scheduling, lease heartbeats, backpressure, cancellation, and transient token streaming still rely on manual `setTimeout` + `AbortController` + mutable `Map` state machines.
3. **Leaked D1 bindings and legacy relay debt**:
   - `apps/main` still passes raw `D1Database` across handlers and helpers instead of the uniform `SqlClient` port (`packages/sql-client/src/ports.ts`), hindering parity across PostgreSQL, MySQL, D1, and DO SQLite (`CfDoSqlClient`).
   - Legacy `RuntimeRoom` DO, `AcpProxyHarness` (`acp-proxy-loop.ts`), and `oma bridge` duplicate execution transport already superseded by the official CMA Environment Work / sandbox architecture (ADR 0005 / ADR 0008).

---

## Decision

### 1. Three-Plane Decoupling Behind Effect.js Services (`Context.Tag` / `Layer`)

Every runtime host composes three decoupled planes using Effect.js `Context.Tag` services and `Data.TaggedError` domain failures in `@open-managed-agents/session-runtime-contract/effect-kernel`:

1. **Control Plane (`SessionControlPlanePort` + `SessionWorkDispatcherPort`)**:
   - Owns committed Event Log appends, `SessionProjectionState` projection updates, fenced execution claims (`claimReadyThreads` / `renewThreadClaim` / `settleThreadClaim`), and non-blocking work dispatch signals (`SessionWorkQueueMessage`).
   - Executes only short atomic storage operations (e.g. ~5ms SQLite/PG/MySQL transactions) and **never holds slow LLM or sandbox I/O**.
2. **Brain Plane (`BrainStepExecutorPort` + `@open-managed-agents/agent-harness/effect-brain`)**:
   - Stateless single-step turn executor. Claims or receives a fenced `(workspaceId, sessionId, threadId)` step, reads committed history (`seq >= lastCompactedSeq`), executes one bounded model/outcome/compaction step, emits transient token/thinking/tool-input deltas through `EphemeralFanoutPort`, commits canonical events & tool dispatches back to the Control Plane, and parks immediately when worker tools or client confirmations are open.
3. **Tool Plane (`ToolRequestWorker` / `SqlToolRequestStore`)**:
   - Stateless fenced tool worker executing sandbox/host tools with CC-style per-call concurrency (`read_only` / `exclusive` / `resource_key`) and posting canonical `user.tool_result` receipts back to the Control Plane.

### 2. Effect.js Runtime Kernel (`@open-managed-agents/session-runtime-contract/effect-kernel`)

- **Typed errors (`Data.TaggedError`)**: `ControlPlaneError`, `LeaseLostError`, `BrainStepError`, `BrainCancelledError`, `FanoutError`.
- **`EffectSlotRunner`**: Replaces manual concurrency & timer orchestration with Effect primitives:
  - `Effect.Semaphore` enforces strict `maxSlots` backpressure.
  - `Queue.sliding(1)` coalesces push-wake signals with zero unbounded memory growth.
  - Per-slot `Scope` + `Effect.forkScoped` + `Schedule.spaced` runs the lease heartbeat fiber and guarantees heartbeat fiber interruption & join **before** `settleThreadClaim` executes (structurally eliminating renew-vs-settle races).
  - `LeaseLostError` immediately interrupts the step fiber and flips the bridged `AbortSignal` so in-flight HTTP/LLM/sandbox requests terminate cleanly.
  - Supports continuous `runLoop` (Node), bounded `drainOnce` (Cloudflare alarm / Vercel), and direct `executeClaim` (Cloudflare Queue Consumer Worker).
- **`CoalescingFanoutBuffer` (`EphemeralFanoutPort`)**:
  - Coalesces consecutive transient `*_delta` frames sharing `(type, id, threadId)` over a configurable window (default 150ms), flushing immediately on lifecycle boundaries (`*_end`), buffer cap, or `Scope` exit. Cuts transient RPC/WS traffic by ~10–30x during fast token streaming.
- **Promise Boundary (`runKernelEffect`)**:
  - Public host boundaries unwrap Effect `Exit` / `Cause` so `FiberFailure` never leaks across Promise APIs.

### 3. Uniform `SqlClient` & Composable Node Roles (`OMA_ROLE`)

- `apps/main` replaces bare `D1Database` parameters with `SqlClient` (`packages/sql-client`), allowing identical code to run over Cloudflare D1 (`CfD1SqlClient`), Cloudflare DO SQLite (`CfDoSqlClient`), PostgreSQL (`PostgresSqlClient`), MySQL (`Mysql2SqlClient`), and SQLite (`BetterSqlite3SqlClient`).
- `packages/control-plane-node` and `apps/main-node` compose Control Plane HTTP, Brain Runner, and Tool Worker via Effect `Layer`s selected by `OMA_ROLE=all|control-plane|brain|tool` (default `all` preserves single-process self-hosting while enabling split-process horizontal scaling).

### 4. 0-Hold Cloudflare `SessionDO` + Stateless Cloudflare Queue Consumer Worker

- `SessionDO` shrinks into a **0-hold Control Plane DO**:
  - Uses `CfDoSqlClient` + a short-lived in-memory projection cache (invalidated on commit/eviction) for ~5ms atomic reads/writes.
  - Maintains client subscriptions via Hibernatable WebSockets (`ctx.acceptWebSocket`), receiving coalesced transient delta batches over short internal RPCs.
  - Dispatches ready session steps and durable tool drains via a ~2ms non-blocking `SESSION_WORK_QUEUE.send(SessionWorkQueueMessage)` (with `alarm()` as crash-recovery safety net and an inline fallback when no queue binding is configured in local/unit tests) and immediately returns so the DO hibernates at $0 wall-clock duration.
- A stateless Cloudflare Queue Consumer Worker (`apps/agent` `queue()` handler, 15-minute wall-clock limit, `cpu_ms: 300000`, $0 wall-clock billing) runs `BrainKernel` steps and `ToolRequestWorker` drains, writing coalesced deltas and committed results back to `SessionDO`.

### 5. Retire Legacy Relay Stack

- Remove `RuntimeRoom` DO (recording `{ "tag": "v6", "deleted_classes": ["RuntimeRoom"] }` in `apps/main/wrangler.jsonc`), `apps/agent/src/runtime/runtime-room-relay.ts`, `AcpProxyHarness` (`packages/agent-harness/src/acp-proxy-loop.ts`), `apps/main/src/routes/runtimes.ts`, and `oma bridge` CLI subcommands.

---

## Consequences

### Positive
- **85–97% Cloudflare DO duration cost reduction** at scale by eliminating wall-clock holds during LLM streaming and sandbox tool execution.
- **Single Effect.js concurrency & lifecycle kernel** shared across Node (`all` and split roles), Cloudflare (0-hold DO + Queue Worker), and tests, with structured cancellation and typed errors.
- **True storage backend uniformity** across PostgreSQL, MySQL, Cloudflare D1, and Cloudflare DO SQLite via `SqlClient`.
- **Smaller attack & maintenance surface** after removing `RuntimeRoom`, `acp-proxy`, and `oma bridge`.

### Trade-offs & Mitigations
- **Small transient delta latency (+100–150ms coalescing window)**: Imperceptible to human readers while cutting DO/WS RPC fanout by an order of magnitude; lifecycle events (`*_end`, canonical committed events) flush immediately with zero delay.
- **Queue delivery is at-least-once**: Every `SessionWorkQueueMessage` is a wake/dispatch hint only; `SessionControlPlanePort` lease fencing (`attemptId`, `generation`) and idempotent `appliedSeq` projection folds guarantee exactly-once state transitions even under duplicate deliveries.
- **Breaking removal of legacy `oma bridge` / `RuntimeRoom`**: Superseded by official CMA Environment Work (`ADR 0005` / `ADR 0008`); documented clearly in release notes and CLI help.
