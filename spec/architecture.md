# FVDD Architecture & CALM Boundaries (`spec/architecture.md`)

> Companion architecture narrative for Formal-Verification-Driven Design (FVDD / VGD / PDD).
> The compiled Single Source of Truth for numbered invariants lives in [`spec/ledger.ilvm`](./ledger.ilvm), and [`spec/invariants.md`](./invariants.md) is its auto-rendered read-only Markdown view verified by `ilvm check` and `ilvm build --emit markdown --check`.

---

## 1. Implicit State Machine Audit & CALM Coordination Boundaries

Following the **CALM** theorem (Consistency As Logical Monotonicity):

### 1.1 Monotonic Transitions (Join-Semilattice / Order-Insensitive Safe)
| Concept | Monotonic Lattice / Property | Core Representation |
|---|---|---|
| Event Log Sequence Watermark | `appliedSeq: nat` strictly non-decreasing (`max`); duplicate `seq <= appliedSeq` is idempotent no-op | `SessionThreadProjection.appliedSeq` |
| Claim Generation Fence | `claimGeneration: nat` strictly increases on every claim acquisition; stale `(ownerId, attemptId, generation)` rejected forever | `SessionProjectionFsmState.claimGeneration` |
| Compaction Watermark | `lastCompactedSeq: nat` non-decreasing; bounded by `appliedSeq` | `SessionThreadProjection.lastCompactedSeq` |
| Interrupt Watermark | `interruptRequestedSeq: nat \| null` non-decreasing | `SessionThreadProjection.interruptRequestedSeq` |
| Absorbing Termination | `phase === "terminated"` forms a top/absorbing element (`⊤`): once entered, no subsequent event may leave `"terminated"` or re-open calls/ready work; in `ToolRequest`, `completed` and `cancelled` are absorbing terminal states (`publishedAtMs` is one-shot monotonic once set) | `SessionThreadProjection.phase`, `SessionTurnState.phase`, `ToolRequestRecord.state` |
| ToolRequest Revision & Attempts | `revision >= 1` strictly increases on every state, lease, or publish mutation; `attemptCount >= 0` strictly increases only on claim acquisition | `ToolRequestRecord.revision`, `ToolRequestRecord.attemptCount` |
| EnvironmentWork Claim Generation | `revision >= 1` strictly increases on every mutation; `claimGeneration: nat` is strictly monotonic per Work and retained after `stopped`; `stopRequestedAtMs` is one-shot monotonic | `EnvironmentWorkItemRecord.claimGeneration`, `EnvironmentWorkItemRecord.revision`, `EnvironmentWorkItemRecord.stopRequestedAtMs` |
| SessionSandbox Version & Handle Tombstones | `version: nat` strictly increases by `+1` on every CAS write; `lifecycleRevision` strictly increases by `+1` on lifecycle transitions and stays unchanged (never synthesized on legacy records) on metadata-only actions; `retiredHandles` tombstone set is grow-only and `released: false -> true` is monotonic; `phase === "released"` is absorbing for lifecycle transitions | `SessionSandboxFsmState.version`, `SessionSandboxFsmState.lifecycleRevision`, `SessionSandboxFsmState.retiredHandles`, `SessionSandboxFsmState.phase` |
| Subagent Fact Replay & Parent Abort | `parentAborted` is one-shot monotonic (`false -> true`); fact replay folds delivered message IDs via `Set` union so previously delivered inputs never replay; `close` is idempotent | `SubagentPoolState.parentAborted`, `SubagentChildRecord.pending`, `SubagentChildRecord.status` |
| EvalTrial Progress & Terminal Absorption | `attempts` and `finalizeRetryCount` increase monotonically within a phase until bounded failure exhaustion; `completed`, `failed`, and `cancelled` are absorbing terminal states (`phase === "done"`) | `EvalTrialFsmState.status`, `EvalTrialFsmState.phase`, `EvalTrialFsmState.attempts`, `EvalTrialFsmState.finalizeRetryCount` |
| EnvironmentCache Absorbing Disposal | `#disposed` is one-shot monotonic (`false -> true`): once `dispose()` begins, concurrent `acquire()` resumes never repopulate `#pending` or `#hitFailures` | `EnvironmentCache.#disposed`, `EnvironmentCache.#pending`, `EnvironmentCache.#hitFailures` |
| Node Turn Lifecycle Monotonicity & Absorption | `phase` (`Active(0) -> Finalizing(1) -> Closed(2)`) and `sandbox_state` (`Deferred(0) -> Ready(1) -> Lost(2)`) advance monotonically; `Closed` absorbs all transitions with `heartbeat == Stopped`; `Lost` absorbs sandbox readiness; one-shot latches (`running_emitted`, `dispatched_confirmed_worker`, `failure_reported`) never reset | `spec/protocols/node_turn_lifecycle.ilvm` -> `packages/session-runtime-contract/src/ilvm/node_turn_lifecycle_v1.ts` |
| Cloudflare DO Turn Settlement Monotonicity & Absorption | `phase` (`Active(0) -> Settling(1) -> Settled(2)`), `memory_sync` (`Untouched(0) -> Synchronized(1) \| Failed(1)`), and `tools` (`Open(0) -> Disposed(1)`) advance monotonically; `Settled` absorbs all transitions with `tools == Disposed`; `LeaseLost` preemption suppresses post-loss rescue sync, catch-all `idle`, and `portsSandbox.endExecution()`; one-shot latches (`idle_emitted`, `terminal_reported`) never reset | `spec/protocols/cf_turn_settlement.ilvm` -> `packages/session-runtime-contract/src/ilvm/cf_turn_settlement_v1.ts` |

### 1.2 Non-Monotonic Atomic Coordination Points (Require Single Atomic Serialization)
Non-monotonic decisions ("no other active holder exists", "this token is the sole active hash", "seq matches previous head") MUST execute inside a single atomic CAS statement or row-locked serializable transaction:
1. **`claimReadyThreads`** — Single-winner claim acquisition:
   - PostgreSQL / MySQL: explicit `rowLockTransactions` with `FOR UPDATE SKIP LOCKED` inside transaction.
   - SQLite / Cloudflare D1: single-statement atomic `UPDATE ... WHERE claim_generation = ? AND ready_kind != 'none' AND (claim_owner_id IS NULL OR claim_expires_at_ms <= ?)`.
2. **`applyEvents`** — Monotonic projection fold + `openCalls` sync:
   - PostgreSQL / MySQL: `INSERT ... ON CONFLICT DO NOTHING` / `INSERT IGNORE` anchor row + `SELECT ... FOR UPDATE` row lock before fold & write.
   - SQLite / Cloudflare D1: `INSERT OR IGNORE` anchor + retry loop executing atomic `sql.batch([UPDATE ... WHERE applied_seq = ?, changes() guard, ...openCalls mutations])` to prevent stale concurrent overwrites.
3. **`replaceTokenHash`** — Immediate zero-grace token rotation on `sandbox_token_hashes`:
   - Atomic CAS loop on `WHERE ... AND generation = ? AND COALESCE(sandbox_token_hashes, '') = ?`.
4. **Tool Concurrency Locking & Durable `ToolRequest` Claim Admission**:
   - Non-monotonic conflict checks between `exclusive`, `resource_serial`, and `parallel_safe` tool calls.
   - Durable `ToolRequest` coordination across SQLite/D1 (atomic `NOT EXISTS` admission-order + resource CAS), PostgreSQL (`pg_advisory_xact_lock` + `FOR UPDATE`), and MySQL (`managed_tool_request_locks` PK lock + `FOR UPDATE`).
5. **`EnvironmentWork` Claim & Session Ensure**:
   - `ensureSession` enforces at most one consumable Work (`queued` / `starting` / `active`) per `(workspaceId, sessionId)` via atomic `managed_sessions` revision CAS.
   - `claimAvailable` atomically selects in starvation-free order, increments `claimGeneration` and `revision`, clears `sandbox_token_hashes = NULL`, and sets the fresh `heartbeatTtlSeconds`.
6. **`SessionSandbox` CAS Publication & Handle Retirement**:
   - Single-writer CAS on `version` (`save(next, expectedVersion)`) serializes lifecycle publication, retired-handle tombstoning, and snapshot discard acknowledgement; `retireHandle` and lifecycle publication race on the same `version` so a retired `(provider, runtimeId)` handle can never be resurrected.
7. **`Subagent` Concurrency Admission & Serialized Mutation Queue**:
   - `SessionSubagents.mutate` serializes `create` / `send` / `interrupt` / `close` / `resume` so `activeTurnCount + pendingCreates <= maxConcurrent` never races.
8. **`EvalRun` Cancel-Preserving Save & Keyed Message Admission**:
   - `persistRun` checks whether a run was cancelled before overwriting row state; keyed `sendUserMessage` guarantees idempotent message admission across scheduler restarts and transient response loss.
9. **Cloudflare `executionEgress::bind` Atomic Networking Commit**:
   - `lastNetworking` is committed only after `runtime.setOutboundContext(...)` succeeds, preventing a throwing `describeSandbox()`, `tokenFor()`, or `setOutboundContext()` call from leaking uncommitted networking policy into a subsequent `revoke()`.

### 1.3 Legacy Implicit State Machines & Strangler Fig Rollout Status
*(Excluded from these waves; `apps/matter/`, `apps/integrations/`, and `packages/integrations-core/` remain untouched per user scope.)*
- `apps/agent/src/runtime/session-do.ts` `cf_agents_state` shadow fields (`pending_tool_calls`, `outcome`, `outcome_iteration`, `outcome_evaluations`) — **eliminated in Wave 4B**: derived from DO SQLite Event Log + `SessionProjectionDoIndex` (`do_session_open_calls`, `do_session_thread_projection`, `do_session_pending_seqs`), with `_outcomeRubricCache` held ephemerally in DO isolate memory and legacy JSON shadow keys stripped on load/save.
- Three parallel Turn Orchestration loops (`session-do.ts`, `cf-host-brain-queue.ts`, `node-managed-session-runner.ts`) — **unified in Wave 4** onto Ring-1 `SessionTurn` + Ring-3 Persist-Before-Effect `SessionTurnDriver` (`runSessionTurn`).
- Dual scheduling write-path (`managed_session_executions` vs `session_thread_projection`) across `NodeSessionExecutionWorker`, Vercel drainer, and `sandbox-token-store-sql.ts` — scheduled for cutover wave.

---

## 2. Numbered Invariant Ledger

The canonical, machine-checked obligation ledger is maintained in [`spec/ledger.ilvm`](./ledger.ilvm) and rendered to [`spec/invariants.md`](./invariants.md):

```sh
ilvm check spec/ledger.ilvm --root . --require-prefix INV-S,INV-L,INV-SEC --verify-markdown spec/invariants.md
ilvm build spec/ledger.ilvm --emit markdown --out spec/invariants.md --check
```

---

## 3. Monorepo 5-Ring Topology Mapping

```text
spec/ledger.ilvm                           [Ring 0] Compiled Formal Invariants Ledger (SSoT)
spec/invariants.md                         [Ring 0] Auto-Rendered Read-Only Invariants Ledger View
spec/architecture.md                       [Ring 0] CALM Coordination Boundaries & 5-Ring Topology Narrative
spec/protocols/node_turn_lifecycle.ilvm    [Ring 0] Compiled `.ilvm` Protocol Spec (`INV-S13`, `INV-L9`)
spec/protocols/cf_turn_settlement.ilvm     [Ring 0] Compiled `.ilvm` Protocol Spec (`INV-S14`, `INV-L10`)
packages/session-fsm/                      [Ring 1] Pure Deterministic Zero-Dep FSM Core (5-file layout)
packages/session-runtime-contract/         [Ring 2] Thin Ports, Effect Runtime Kernel Interfaces, Pure Policy Re-exports, Zero-Drift ILVM Cores (`src/ilvm/node_turn_lifecycle_v1.ts`, `src/ilvm/cf_turn_settlement_v1.ts`)
packages/session-runtime/src/session-turn-driver.ts [Ring 3] Unified Persist-Before-Effect Turn Orchestration Shell
packages/managed-agents-adapters-sql/      [Ring 3] Multi-Backend SQL Shell (SQLite / CF D1 / PostgreSQL / MySQL)
packages/sandbox-gateway/                  [Ring 1/2 Security] Vault Substitution & Token Authority
scripts/check-fvdd-boundaries.mjs          [Ring 4 / Slot 1] Static Purity & Spec Alignment Lint
scripts/check-ilvm.mjs                     [Ring 4 / Slot 1+] ILVM Compiled Ledger, Purity & Protocol Gate
packages/session-fsm/test/*.bfs.test.ts    [Ring 4 / Slot 2] Code-Level Bounded BFS State Explorers & Liveness
packages/sandbox-gateway/test/*.property.* [Ring 4 / Slot 3] Seeded Deterministic Security Property Harness
packages/session-fsm/test/*.dst.test.ts    [Ring 4 / Slot 5] Deterministic Simulation Testing (DST Swarm)
packages/session-runtime/test/session-turn-driver.cancel-safety.test.ts [Ring 4 / Slot 5] Per-await LeaseLost & Interrupt Matrix
packages/managed-agents-adapters-sql/test/ [Ring 4 / Slot 5+6] Multi-Backend Differential Oracle & SQL CAS Contract
```

### Strangler Fig Rollout Waves
- **Wave 1 (Done)**: Establish `spec/invariants.md`, extract Ring-1 `packages/session-fsm` (`session-projection` + `session-turn`), connect `session-runtime-contract`, fix SQLite/D1 `applyEvents` CAS guard and 4-dialect `settleThreadClaim` termination guard, wire Slots 1, 2, 3, 5, 6 + anti-vacuity tests.
- **Wave 4 (Done — Turn Orchestration)**: Drive all 3 Turn Orchestration runtimes (`session-do.ts`, `cf-host-brain-queue.ts`, `node-managed-session-runner.ts`) through Ring-1 `SessionTurn` + Ring-3 `SessionTurnDriver` (`runSessionTurn`), backed by per-`await` Slot 5 cancel-safety matrix + anti-vacuity tests; tighten `SessionDO` line ratchet.
- **Wave 4C (Done — ToolRequest FSM)**: Extract Ring-1 `packages/session-fsm/src/tool-request/` (`INV-S5`, `INV-S7`, `INV-L4`), wire `InMemoryToolRequestStore` and 4-dialect `SqlToolRequestStore` onto shared FSM decisions/fencing/head-of-line publish selection, reconcile enqueue id/idempotency and multi-thread publish parity, and back with Slot 2 BFS + anti-vacuity mutants, Slot 5 200-seed DST, and Slot 5+6 25-seed `InMemory` vs `Sql` Differential Oracle.
- **Wave 4D (Done — EnvironmentWork FSM)**: Extract Ring-1 `packages/session-fsm/src/environment-work/` (`INV-S8`, `INV-L5`), wire `environment-work-store`, `MemoryEnvironmentWorkStore`, `SqlEnvironmentWorkClaimPort`, and `EnvironmentWorkApplicationService` / `EnvironmentWorkEnqueuerService` onto shared transitions and ADR 0005 bearer/host claim confinement, reconcile Memory vs SQL starvation order and fresh lease TTL parity, and back with Slot 2 BFS + anti-vacuity mutants, Slot 5 200-seed DST, and Slot 5+6 25-seed Memory vs SQL Differential Oracle.
- **Wave 4E (Done — SessionSandbox FSM)**: Extract Ring-1 `packages/session-fsm/src/session-sandbox/` (`INV-S9`, `INV-L6`), wire `packages/session-runtime/src/session-sandbox-state.ts` onto `stepSessionSandbox` and pure state helpers while preserving CAS `SessionSandboxState` parity, reject resurrection of snapshots already queued in `pendingDiscards`, include `lost` snapshot `pauseRef` in `heldSandboxSnapshots`, and back with Slot 2 exhaustive BFS + 5 anti-vacuity mutants and Slot 5 200-seed DST.
- **Wave 4F (Done — Subagent FSM)**: Extract Ring-1 `packages/session-fsm/src/subagent/` (`INV-S10`, `INV-L7`), wire `packages/session-subagents/src/subagents.ts` onto `stepSubagentPool` and `restoreSubagentFromFacts`, preserving serialized concurrency capacity, FIFO queue delivery, idempotent `close`, and parent-abort termination, backed by Slot 2 BFS + 5 anti-vacuity mutants and Slot 5 200-seed DST.
- **Wave 4G (Done — EvalTrial FSM)**: Extract Ring-1 `packages/session-fsm/src/eval-trial/` (`INV-S11`, `INV-L8`), wire `packages/evals-runner/src/harbor.ts` & `packages/evals-runner/src/tick.ts` onto `stepEvalTrial`, `selectNextEvalTrialSlots`, `summarizeEvalTask`, and `summarizeEvalRun`, fixing missing `phase: "done"` on failed `messages` trials, backed by Slot 2 BFS + 5 anti-vacuity mutants and Slot 5 200-seed DST.
- **Wave 2A (Done — Partial Legacy Store Decoupling)**: Retire `@open-managed-agents/session-secrets-store` and its legacy `resolveGithubCredentials` fallback, decouple CF `/v1/oma/stats` onto `resolveTenantSql` against canonical `managed_sessions`/`managed_environments`/`managed_vaults`/`managed_skills` tables, and clean unused legacy store imports in `node-scheduler-jobs.ts`. Remaining Wave 2 items (`internal.ts`, `NodeInstallBridge`, `files-store`, `memory-store`, `dreams-store`, `mcp-proxy`/`inference-proxy`) stay for follow-up waves; `apps/matter/`, `apps/integrations/`, and `packages/integrations-core/` remain untouched.
- **Wave 3**: Retire abandoned `/v1/oma/*` CRUD routes & plural `*-store` packages, decouple `packages/services` from `D1Database`/`Env`, unify control-plane composition.
- **Wave 4B (Done — SessionDO Shadow State Elimination)**: Drop `pending_tool_calls`, `outcome`, `outcome_iteration`, and `outcome_evaluations` from `SessionDO` / `session-do-brain-bridge.ts` `cf_agents_state`; derive parked worker/client calls, active outcome iteration, and evaluation verdicts from `SessionProjectionDoIndex` + `events` (with `do_session_pending_seqs` deferring unconsumed queue rows); add Stage 5 FVDD CI gates (`test:fvdd`, `fvdd-nightly.yml`, pre-push check, CEGIS regression suite).
- **ILVM Wave 1 (Done — Compiled Ledger SSoT, CI Gate & First Bug Fixes)**: Promote `spec/ledger.ilvm` to the compiled Single Source of Truth with auto-rendered zero-drift `spec/invariants.md`, move CALM/topology narrative to `spec/architecture.md`, wire `scripts/check-ilvm.mjs` + CI/nightly ILVM v1.1.0 gates + advisory PR seam diff, and fix `INV-S12` (`EnvironmentCache` post-dispose non-resurrection) and `INV-SEC5` (Cloudflare `executionEgress::bind` atomic networking policy commit).
- **ILVM Wave 2 (Done — First Compiled `.ilvm` Protocol & Zero-Drift TS Core)**: Author `spec/protocols/node_turn_lifecycle.ilvm` (`INV-S13`, `INV-L9`), generate zero-drift `packages/session-runtime-contract/src/ilvm/node_turn_lifecycle_v1.ts` (verified byte-for-byte in `scripts/check-ilvm.mjs`), add unit + anti-vacuity BFS coverage in `packages/session-runtime-contract/test/node-turn-lifecycle.ilvm.test.ts`, and eliminate `DefaultNodeManagedSessionRunner.runAcceptedTurn()`'s 8-boolean implicit FSM in `packages/control-plane-node/src/lib/node-managed-session-runner.ts` with online fail-fast RV monitoring.
- **ILVM Wave 3 (Done — Cloudflare DO Turn Settlement Compiled Core & Zero-Drift TS Codegen)**: Author `spec/protocols/cf_turn_settlement.ilvm` (`INV-S14`, `INV-L10`), generate zero-drift `packages/session-runtime-contract/src/ilvm/cf_turn_settlement_v1.ts` (verified byte-for-byte in `scripts/check-ilvm.mjs`), add unit + anti-vacuity BFS coverage in `packages/session-runtime-contract/test/cf-turn-settlement.ilvm.test.ts` and Cloudflare runtime regressions in `apps/agent/tests/cf-turn-settlement.test.ts`, and replace `processSessionDoUserMessage()`'s scattered closure booleans and `syncMemoryBeforeIdle` early-return state tear in `apps/agent/src/runtime/session-host/turn-executor.ts` with `CfTurnSettlementController` + online fail-fast RV monitoring (eliminating both HIGH ILVM findings in `turn-executor.ts`).
- **Wave 5**: Cut over production scheduling & sandbox token fencing to `RuntimeSlotRunner` + `SqlSessionProjectionStore` across SQLite/D1, PostgreSQL, and MySQL; retire `managed_session_executions` double-write; lock CI ratchets and docs.
