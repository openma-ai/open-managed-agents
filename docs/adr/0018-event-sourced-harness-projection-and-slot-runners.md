# ADR 0018: Event Log as Sole Ground Truth, Lightweight Projection Indexes, Unified Slot-Based Pull Runners, and DO-as-Assembly Convergence

**Status**: Accepted (2026-12-03)
**Owner**: @openma
**Tracking**: Follow-up to #615 (PR #637)
**Supersedes**: None (evolves ADR 0006 & #615 incrementally)
**Related**: [`0005-self-hosted-worker-runtime-resources.md`](./0005-self-hosted-worker-runtime-resources.md), [`0006-session-execution-authority.md`](./0006-session-execution-authority.md), [`0007-sandbox-credential-egress.md`](./0007-sandbox-credential-egress.md), [`0014-session-sandbox-provisioning-and-tool-wall.md`](./0014-session-sandbox-provisioning-and-tool-wall.md), [`0016-workspace-root-from-image.md`](./0016-workspace-root-from-image.md)

---

## Context

Issue #615 (PR #637) split the model dispatcher from the durable tool worker so model turns park instead of holding sandbox I/O inline. However, three structural issues remain in the runtime across Cloudflare and Node:

1. **Repeated O(N) full-history scans on every wakeup**:
   - On Node, `DefaultNodeManagedSessionRunner.accept()` (`packages/control-plane-node/src/lib/node-managed-session-runner.ts`) loads all `historyEvents` and linearly scans the log multiple times (`answeredToolCallIds`, `openBatchToolCalls`, `hasRequiresActionIdleInCurrentTurn`, `hasDispatchedUnknownWarning`, `findActiveManagedOutcome`, `eventsToMessagesAsync`).
   - On Cloudflare, `SessionDO` (`apps/agent/src/runtime/session-do.ts`) re-scans `history.getEvents()` on `toolUseAlreadyAnswered`, `toolUseExists`, `shouldAppendWorkerAgentResult`, and `pendingActions`.
2. **Dual-source truth drift**:
   - Cloudflare `SessionDO` keeps mutable shadow state (`pending_tool_calls`, `outcome`, `outcome_iteration`, `outcome_evaluations`) in `cf_agents_state` alongside `events`. Any missed sync or eviction between event append and `setState` causes drift.
   - Node's `managed_session_events` currently orders rows by `(processed_at, id)` and rewrites `processed_at` when queued inputs are consumed (`packages/session-event-store-sql/src/index.ts`), preventing strictly monotonic `applied_seq` incremental projection.
3. **Host divergence across Cloudflare, Node, Vercel, and Personal PC**:
   - Maintaining separate orchestration loops in `SessionDO`, `node-managed-session-runner.ts`, `apps/main-vercel`, and local runner relays duplicates state transitions and blocks moving the pure harness kernel to Sans-I/O Rust/WASM.

---

## Decision

### 1. Event Log Is the Sole Ground Truth

- Every domain fact about a Session and its threads (turn phase, open tool/custom/MCP calls, permission decisions, active outcome + iteration, compaction cursor, cumulative usage, terminal status) **must** be derived solely from the append-only Event Log.
- **Rebuildability Invariant**: Truncating every projection/index table and replaying committed events `seq = 1..N` **must** produce identical projection state and identical scheduling decisions.
- Runtime concurrency-control metadata (`owner_id`, `attempt_id`, `generation`, `lease_expires_at_ms`, `sandbox_token_hashes`) is ephemeral lease state, never domain truth.

### 2. Strictly Monotonic Immutable Event Sequence (`event_seq`)

- Every committed event in `managed_session_events` receives a strictly monotonic, immutable per-session `event_seq` at commit time (aligned with Cloudflare DO SQLite `events.seq`).
- Stamping `processed_at` on a queued input **must never** mutate `event_seq`.

### 3. Two Lightweight Projection & Acceleration Index Tables

Supported identically across Cloudflare D1 / DO SQLite, Node SQLite, PostgreSQL, and MySQL:

1. **`session_thread_projection`** (1 row per `(workspace_id, session_id, thread_id)`):
   - Watermark & acceleration: `applied_seq`, `phase` (`idle | running | parked_worker | requires_action | terminated`), `last_compacted_seq`, `active_outcome_id`, `active_outcome_seq`, `active_outcome_iteration`, `open_worker_count`, `open_client_count`, `open_unknown_count`, `last_status_seq`, `interrupt_requested_seq`, `usage_json`.
   - Single-lane slot runnable view: `ready_kind` (`none | model | outcome | compact`), `ready_at_ms`, `claim_owner_id`, `claim_attempt_id`, `claim_generation`, `lease_expires_at_ms`, `attempt_count`, `deadline_at_ms`, `sandbox_token_hashes`.
2. **`session_open_calls`** (sparse table: only currently open calls, deleted when closed):
   - Key: `(workspace_id, session_id, thread_id, call_id)`.
   - Fields: `call_kind` (`tool | custom | mcp | host_orch`), `lane` (`worker | client | confirm`), `state` (`pending_confirm | queued | claimed | held | completed_unpublished | unknown_outcome`), `tool_name`, `tool_use_seq`, `batch_seq`, `concurrency`, `resource_key`, `available_at_ms`, `external_handle`, `claim_*`, `sandbox_token_hashes`.

### 4. Pure Sans-I/O Kernel + 3 Core Platform Ports

The shared runtime core (`@open-managed-agents/session-runtime-contract/projection` and `./slot-runner`, directly portable to Rust `wasm32-unknown-unknown`) owns only pure functions and platform-neutral slot coordination:

- `foldSessionEvent(state, event)` — pure deterministic reducer advancing thread projection & open calls.
- `decideSessionStep(state)` — pure decision of next atomic step (`call_model | evaluate_outcome | compact | await_tools | await_client | idle | terminated`).
- `rebuildSessionProjection(events)` — full replay proving Event Log is sole ground truth.
- `SessionSlotRunner` — push-wake hint + steady-state slot-based pull controller with strict backpressure and fencing.

Hosts (`apps/main-node`, Cloudflare `RunnerHostDO`, `apps/main-vercel`, personal PC CLI) compose only **3 core Ports** (+ optional ephemeral `StreamFanoutPort`):

1. **`EventProjectionStorePort`**: atomic event append + projection fold, `readTail(seq >= last_compacted_seq)`, slot claim/renew/settle.
2. **`WakeSchedulerPort`**: best-effort push wake + steady-state slot polling (Node timer / PG `LISTEN`, Cloudflare `RunnerHostDO` RPC wake + DO `alarm()`, Vercel Queues/Cron).
3. **`ModelStreamPort`**: single-step LLM streaming `fetch` (model turn, outcome judge, compaction).

Tool execution is completely decoupled from the harness core:
- Model turns append `agent.tool_use` to the Event Log and release their slot immediately.
- Cloud deployments run an **Environment Dispatcher** (`CF / Vercel / Docker / E2B / Fly`) that boots/wakes a sandbox running the in-sandbox worker; self-hosted servers and personal PCs run the exact same **Worker SDK / `oma worker` CLI** directly on the host OS (no microVM/BoxLite required on personal PCs).
- Workers pull `session_open_calls` over authenticated fenced APIs (with long-running tools supporting `state = 'held'` + `external_handle` just like `custom_tool`), keep Vault credentials strictly in the control-plane egress proxy, and POST fenced `tool_result` events back to the Event Log.

---

## Consequences

- Eliminates repeated O(N) full-history scans in both Node and Cloudflare hot paths.
- Eliminates `cf_agents_state` shadow drift and enables shrinking `SessionDO` into a pure polling & port-composition shell (`RunnerHostDO`).
- Unifies cloud sandboxes, Vercel serverless workers, enterprise self-host, and personal PC CLIs under one event-driven pull-worker protocol.
- Creates a clean zero-I/O boundary for porting the pure reducer/projector to Rust → WASM without touching storage or sandbox adapters.

---

## Rollout

1. **Phase 1 (completed)**: Formalize ADR 0018; implement pure `foldSessionEvent` / `decideSessionStep` / `SessionSlotRunner`; add immutable `event_seq` + `session_thread_projection` + `session_open_calls` across D1/DO SQLite, Node SQLite, PostgreSQL, and MySQL; implement `SqlSessionProjectionStore` with full dialect conformance tests; wire incremental projection into Node `SqlSessionEventStore` / composition and Cloudflare `SessionDO` hot paths.
2. **Phase 2 (completed)**: Complete the generic **MA Primitive Layer** (`HarnessSession` dynamic per-turn host tools, non-blocking `compact` lane, multi-thread `openThread`, `agent.tool_held` parking); cut Node control plane (`IncrementalWireProjection`, `NodeProjectionSlotRunner`, shared `managedSessionsComposition.runtimeProjection`), Vercel Serverless (`createVercelProjectionDrainer` + `/api/openma/tools/held/complete`), and Cloudflare `SessionDO` (`laneSettleOnlyReason`, `agentEventCount`) onto the projection index; ship zero-BoxLite personal-PC local ports (`createLocalAgent`, `createLocalSqlitePorts`, `createLocalSqliteAgent`, `LocalPullToolWorker`) and `oma local` / `oma worker` CLI commands.
3. **Phase 3 (future)**: Migrate external products (such as `openma-ai/pi-bot`) onto the MA primitive layer; optionally swap the pure TS reducer/projector kernel with `crates/harness-core` (Rust → WASM + Native).

## 8. MA Primitive Layer & Standalone Local Mode

Because `PiHarness`, `HarnessSession`, and the event-sourced projection kernel depend only on platform-neutral Ports (zero `node:*`, `cloudflare:*`, or SQL imports in core), MA provides a generic, composable runtime primitive layer that powers Cloud OMA, Vercel Serverless, standalone personal-PC agents, and downstream agent products such as `openma-ai/pi-bot` without reinventing Pi/SQLite orchestration:

| Capability | MA Primitive | Package Export |
|---|---|---|
| Monotonic Event Log + durable persistence | `HarnessEventLogPort`, `InMemoryHarnessEventLog`, `LocalJsonlHarnessEventLog`, `LocalSqliteHarnessEventLog`, `createLocalSqlitePorts` | `@open-managed-agents/agent-harness/harness-session`, `@open-managed-agents/control-plane-node/local-agent` |
| Deterministic state projection & crash recovery | `foldSessionEvent`, `decideSessionStep`, `rebuildSessionProjection`, `SqlSessionProjectionStore`, `IncrementalWireProjection` | `@open-managed-agents/session-runtime-contract/projection`, `@open-managed-agents/managed-agents-adapters-sql` |
| Streaming fan-out | `HarnessStreamFrame`, `StreamFanoutPort`, `InProcessStreamFanout` | `@open-managed-agents/agent-harness/harness-session` |
| Turn lifecycle (`prompt`, `steer`, `interrupt`, multi-thread) | `createHarnessSession` (`prompt`, `steer`, `interrupt`, `stepOnce`, `runUntilSettled`, `openThread`, `subscribe`, `rebuildProjection`) | `@open-managed-agents/agent-harness/harness-session` |
| Per-turn dynamic host tools & long-running held jobs | `setHostTools` / `resolveHostTools`, `HarnessHostTool(mode: "holdable")`, `holdToolCall(externalHandle)` (`agent.tool_held`), `resolveHeldTool` | `@open-managed-agents/agent-harness/harness-session` |
| Restart-safe client callbacks & tool approvals | `HarnessHostTool(mode: "client_callback")` (`agent.custom_tool_use` → `submitCustomToolResult`), `HarnessToolApprovalPolicy` (`ask` → `confirmTool`) | `@open-managed-agents/agent-harness/harness-session` |
| Non-blocking context compaction | `session.compaction_requested` → `readyKind: "compact"`, `requestCompaction()`, `compact()`, `summarizeContext` | `@open-managed-agents/agent-harness/harness-session` |
| Multi-session slot scheduling (Node / CF / Vercel) | `SessionSlotRunner`, `createHarnessSlotRunner`, `NodeProjectionSlotRunner`, `createCloudflareRunnerHost`, `createVercelProjectionDrainer` | `@open-managed-agents/session-runtime-contract/slot-runner`, `@open-managed-agents/control-plane-node`, `@open-managed-agents/main-vercel` |
| Zero-BoxLite personal-PC agent & pull worker | `createLocalAgent`, `createLocalSqliteAgent`, `LocalPullToolWorker`, `oma local`, `oma worker`, `LocalSubprocessSandbox` | `@open-managed-agents/control-plane-node/local-agent`, `./local-worker`, `@openma/cli`, `@open-managed-agents/sandbox/adapters/local-subprocess` |
| Request interception & budget gating | `beforeModelRequest` hook + `SessionBudgetGate` | `@open-managed-agents/agent-harness/harness-session` |

