# ADR 0021: Open Managed Agents v2 — Pure Rust Kernel, Lock-Free Schema, Language-Agnostic Bonds, Shielded POMDP Meta-Harness, and Plugin-First Console

- **Status**: Accepted (v2 Clean-Slate Baseline)
- **Date**: 2026-12-22
- **Supersedes (for v2)**: Legacy v1 103-table dual-track (`managed_*`) schema, Drizzle multi-dialect runtime drift, TypeScript-only Sandbox SDK v2 coupling, hardcoded `web_fetch`/`web_search`, Better Auth kernel coupling, and monolithic v1 Console.

---

## 1. Context & Drivers

In v1, rapid feature growth produced structural drag across five boundaries:

1. **Schema & Storage Sprawl**: ~103 tables across four Drizzle configs (`cf-auth`, `cf-integrations`, `cf-router`, `node-pg`) plus ~12 runtime `CREATE TABLE`s, 41 migrations, MySQL generated columns, D1 `changes()` overflow workarounds, and session-wide sequence hotspots.
2. **Implicit Concurrency & State Drift**: Runtime lifecycle logic spread across closure booleans, ad-hoc locks, and duplicated Node vs Cloudflare paths.
3. **Tight Outer Coupling**: Better Auth (4 tables), `model_cards`, 10+ TypeScript cloud sandbox SDKs, `env.AI.toMarkdown()`, and OpenMatter's 5-hop MCP polling bridge + duplicate SQLite were entangled with core runtime code.
4. **Dual-Language Maintenance Risk**: Serving lightweight single-machine / distributed microservices alongside Vercel and Cloudflare Workers risked duplicating data-plane codecs across TypeScript and Rust.
5. **Monolithic Console**: `apps/console` coupled React views directly to `better-auth`, `@ai-sdk/react`, TanStack Query hooks, and bespoke Matter/integration UIs.

v2 starts from a clean slate on the `v2` branch (leaving `main` untouched as the stable v1 line) to establish a minimal, formally verified, single-kernel architecture.

---

## 2. Core Architectural Decisions

### 2.1 Five-Ring Onion with Single-Language Core & Language-Agnostic Outer Ring

```text
                spec/protocols/*.ilvm  (Ring 0: Formal SSoT + Proofs)
                         │
        ┌────────────────┴──────────────────────┐
        │ ilvm build --emit rust                │ ilvm build --emit ts
        ▼                                       ▼
crates/openma-core (Ring 1: Pure Sans-I/O)   console/engine (ILVM + Effect-TS)
  • Compiled ILVM Shields & Policies           • Headless SSE watermark stream
  • Shielded Hierarchical C-POMDP Loop         • AuthPlugin & BondPlugin Layers
  • CMA v2 Codecs & v2 SQL DDL Contracts       ▼
        │                                    console/web (Dumb React 19 Shell)
        ▼
crates/openma-storage (Ring 2: 6 SQL CAS Primitives + InMemory Oracle)
        │
  ┌─────┼───────────────────────┬──────────────────────────┐
  ▼                             ▼                          ▼
openma-host              openma-vercel             openma-worker-cf
(Single binary &         (Native Linux Rust        (workers-rs WASM:
 microservices:           vercel_runtime 2.x        HTTP API + SessionDO SQLite
 --role=all|api|          + axum + sqlx)            + Queue Compute Offload
 controller|env-bond)                               + D1 + R2)
  └─────┬───────────────────────┴──────────────────────────┘
        │  Language-Agnostic Wire Protocols + Black-Box Conformance TCK
  ┌─────┼───────────────┬─────────────────────┬────────────────────┐
  ▼                     ▼                     ▼                    ▼
Auth Shell        Environment Bond      Server Tool Bond     Channel Bond
(Rust API Key/    (CRI/CSI protocol:    (web_fetch/search/   (Lightweight
 OIDC/JWT or       Rust local/docker/    custom server-side   OpenMatter via
 external GW)      oma-worker/Proxy +    tools under Shield)  custom_tool)
                   bonds/env-bond-ts)
```

- **Inside the Kernel**: One language (`.ilvm` → pure Sans-I/O Rust `openma-core`, `#![forbid(unsafe_code)]`, `wasm32-unknown-unknown`-compatible). Zero dual-language backend duplication.
- **Outside the Kernel**: 100% language-agnostic wire protocols (HTTP+WS / Unix Domain Socket / CF Service Binding) backed by language-agnostic black-box Conformance suites (`conformance/`). Any Bond or Policy Adapter can be authored in Rust, TypeScript, Python, or Go.

---

### 2.2 v2 Database Schema: 16 Pure Kernel Tables (+ 2 Optional Infra Tables)

#### Global SQL Discipline (PostgreSQL, MySQL, SQLite, Cloudflare D1)
1. **Physical Surrogate `pk` Iron Rule**: Every business table carries an auto-increment `pk` strictly for physical clustered B-tree tail writes and compact 8-byte secondary index pointers. **`pk` is strictly banned from all domain logic, ordering, and cursors.**
2. **Zero Foreign Keys**: `FOREIGN KEY` / `REFERENCES` constraints are banned globally to preserve online DDL, sharding freedom, and dialect parity.
3. **MySQL Compatibility**: All indexed string keys use `VARCHAR(191)` with `utf8mb4_bin` collation.
4. **Zero `FOR UPDATE` & Zero `changes()` Hacks**: All concurrency relies solely on 6 standard SQL CAS primitives (`UNIQUE` + `NOT NULL` subquery epoch guards) executing identically in PG/MySQL/SQLite transactions and D1 `db.batch()`.
5. **No `jobs` Table, No `session_open_calls` Table, No `sessions.last_seq` Hotspot**.

#### Pure Kernel Table Inventory

| Group | Table | Key Columns, Watermarks & Indexes |
|---|---|---|
| **Session Core (4)** | `sessions` | Static config/agent-version snapshot; read-only at runtime (**no `last_seq`**). `UNIQUE(workspace_id, session_id)` |
| | `session_events` | **100% append-only** (never `UPDATE`). `UNIQUE(workspace_id, session_id, thread_id, thread_seq)` (contiguous `1,2,3...` per thread), `UNIQUE(workspace_id, session_id, event_id)` (`sevt_*`), `UNIQUE(workspace_id, session_id, dedupe_key)` (internal fact dedupe e.g. `res:<call_id>`), `KEY(workspace_id, session_id, created_at_ms, event_id)` |
| | `session_threads` | **Zero-JSON fixed-width scalar watermark index** (100% rebuildable from `session_events`): `applied_seq`, `base_seq`, `settled_seq`, `calls_settled_seq` (sliding closed-call watermark replacing `session_open_calls`), `last_input_seq`, `consumed_input_seq` (eliminates concurrent steering / post-interrupt sleep deadlock), `outcome_seq`, `outcome_iteration`, `interrupt_seq`, `active_turn_id`, `phase`, `ready_kind`, `wake_at_ms`, `open_calls_count`. Indexes: `IDX(ready_kind, wake_at_ms)`, `IDX(workspace_id, ready_kind, wake_at_ms)`, `IDX(workspace_id, phase, updated_at_ms)` |
| | `session_thread_leases` | 1:1 with `session_threads`: monotonic `epoch` write fence, `owner_id`, `lease_expires_at_ms`, `last_heartbeat_ms` (isolated from projection rebuilds) |
| **Core Assets (10)** | `agents`, `agent_versions` | Versioned agent specs storing opaque `provider` / `model` / `harness` identifiers (zero provider SDKs) |
| | `vaults`, `credentials` | Encrypted credentials; raw secrets never enter sandboxes |
| | `skills`, `skill_versions` | Versioned procedural Options & script bundle metadata (blobs in `BlobStore`) |
| | `files` | Immutable file metadata (bytes in `BlobStore`) |
| | `memory_stores`, `memories`, `memory_versions` | Persistent cross-episode memory index + inline strong-consistent version audit; mounted at `/mnt/memory/<name>/` via `rclone-oma` FUSE over `/v1/oma/storage` |
| **Contracts & Metering (2)** | `bonds` | Generic outer Bond registration (`kind`, `endpoint`, `capabilities`, `status`) |
| | `usage_events` | Immutable token & picodollar (`u64`) cost ledger |
| **Optional Infra (2)** | `kv_entries`, `leader_leases` | Ephemeral TTL cache & optional background sweeper leadership |

#### Outer-Ring Tables (Maintained Outside Pure Kernel)
- **Auth Shell**: `tenants`, `memberships`, `tenant_invitations`, `api_keys` (no mandatory Better Auth tables).
- **HTTP Shell**: `http_idempotency` (HTTP `Idempotency-Key` 409 conflict & batch replay, keeping `session_events` free of HTTP concerns).
- **Model Shell (`ModelPort`)**: `model_providers` (`pi`-style `(provider, model)` catalog & provider credentials; replaces `model_cards` via DIP).
- **Environment Bond (Private State)**: `env_templates`, `env_instances` (tombstone防复活, Blob checkpoints), `env_leases` (Cloud ≡ Self-Hosted isomorphic `epoch` fence & zero-grace `sandbox_token_hashes`).
- **Channel Bond (`bonds/matter`)**: Minimal binding table for external chat/repo channels.

#### Cursors & Ordering Rules
- **Single-thread stream**: integer `thread_seq` (strictly gap-free under per-thread CAS).
- **Cross-thread session delta**: compact per-thread watermark vector `{ [thread_id]: thread_seq }` — completely immune to PostgreSQL `SEQUENCE` and MySQL `innodb_autoinc_lock_mode=2` non-transactional out-of-order commit visibility holes.
- **Resource list pagination**: `(created_at_ms, id)` millisecond ordering while emitting integer Unix seconds where wire-compatible.

#### The 6 Standard SQL CAS Primitives
1. **`acquireLease`**: `UPDATE session_thread_leases SET epoch = epoch + 1, owner_id = ?, lease_expires_at_ms = ? WHERE (ws, sess, thread) = ? AND epoch = ? AND lease_expires_at_ms <= ?`
2. **`renewLease`**: `UPDATE session_thread_leases SET lease_expires_at_ms = ?, last_heartbeat_ms = ? WHERE (ws, sess, thread) = ? AND epoch = ? AND owner_id = ?`
3. **`appendUserEvents`**: Atomic batch — `INSERT session_events (thread_seq = expected + 1..N)` (colliding on `UNIQUE` rolls back) + `UPDATE session_threads SET applied_seq = expected + N, last_input_seq = ..., wake_at_ms = ... WHERE ... AND applied_seq = expected`
4. **`commitRunnerEvents`**: Atomic batch — `NOT NULL` subquery epoch guard verifying `(owner_id, epoch)` still holds `session_thread_leases`, `INSERT session_events`, `UPDATE session_threads SET applied_seq = ..., settled_seq = ..., calls_settled_seq = ..., consumed_input_seq = ..., wake_at_ms = CASE WHEN last_input_seq > new_consumed THEN now ELSE ... END WHERE ... AND applied_seq = expected`
5. **`settleThread`**: Same epoch-guarded atomic batch clearing/updating `phase`, `active_turn_id`, `ready_kind`, and preserving immediate wakeup whenever `last_input_seq > consumed_input_seq` (liveness guarantee against sleep deadlock).
6. **`parkThreadForCalls` (`RequiresAction` Cold Hibernation)**: Epoch-guarded atomic batch (`WHERE applied_seq = expected`) transitioning `phase = 'requires_action'`, `ready_kind = 'none'`, keeping `open_calls_count = N`, and releasing `session_thread_leases` so slow external calls (`mcp_call`, `custom_tool`, `server_tool`, durable `code_mode`) consume zero RAM/lease until isomorphic `user.*_tool_result` appends atomically wake `phase = 'idle', ready_kind = 'immediate'`. (Environment Bond lease CAS lives strictly in `bonds/env-*`.)

---

### 2.3 Two-Plane Storage & Execution + Cloudflare Pareto Optimum

- **Truth Plane (Storage)**: State tables (`session_events`, `session_threads.wake_at_ms`) are the sole source of truth.
- **Liveness Plane (Mandatory Polling / Cron)**: Every platform guarantees reachability via bounded polling/alarm scanning `IDX(ready_kind, wake_at_ms)`.
- **Low-Latency Plane (Optional Fast-Path Doorbell)**: In-process broadcast channel (single-machine), `PG NOTIFY` / Redis Streams Consumer Groups / NATS Queue Groups (distributed microservices), or `waitUntil`/Queue trigger (Vercel).
- **Cloudflare Workers Pareto Optimum (ADR 0019 Preserved)**:
  - `SessionDO` (SQLite + WebSocket Hibernation + `alarm()`) stays a millisecond-burst coordinator;
  - `CF Queue` (`max_batch_size = 1`) acts strictly as **stateless CPU-only compute offload** for long LLM/tool I/O waits (NOT as PubSub), saving 85–98% DO Duration cost;
  - `D1` holds low-frequency control-plane CRUD via `db.batch()`; `R2` holds immutable blobs & memory bytes.

---

### 2.4 Shielded Hierarchical C-POMDP Meta-Harness

OpenMA's Meta-Harness is modeled formally as a **Safety-Shielded Hierarchical Constrained uPOMDP with Assistance (CIRL)**:

- **Internal Loop Core (`crates/openma-core/src/pomdp/`)** uses **100% pure formal terminology**:

| Formal Kernel Term | Mathematical Role | External CMA / DB Mapping |
|---|---|---|
| `Episode` | Single wake-to-settle execution segment | Session Turn / Thread Run |
| `History` ($h_t$) | Immutable action-observation log | `session_events` |
| `Belief` ($\hat{b}_t$) | Lossy sufficient statistic of $h_t$ | Projected/compacted LLM context |
| `BeliefEstimator` ($\Phi$) | Projection & compaction operator | Context projection + compaction + aux compression |
| `Priors` | Initial cross-episode memory & option index | Memory Stores + Skill catalog |
| `Option` ($\langle I, \pi, \beta \rangle$) | Hierarchical macro-policy | Skill (in-thread) / Callable Agent (child thread) |
| `Policy` ($\pi$) | Decision selector (`NativePolicy` / `.ilvm` / `OpaquePolicy`) | Agent `harness` (`default`, `claude-code`, `codex`, custom) |
| `Action` ($a = (k, \theta_k)$) | Parameterized `Epistemic` or `Pragmatic` action | Built-in / Server / MCP / Custom tool or reply |
| `Observation` ($o_t$) | Noisy partial observation incl. `Ambiguous` | `tool_result` / `user.message` / `dispatched_unknown` |
| `Shield` | `.ilvm`-verified deterministic safety & liveness gate | Lease `epoch`, permissions, concurrency lock, budget cap |
| `Environment` | World transition & observation interface (optional `fork`) | Environment Bond |
| `GoalCriterion` | Goal-conditioned SSP termination check | Outcome evaluation |
| `Budget` | Hard resource constraint vector (`u64` picodollars / steps) | Usage limits & `usage_events` |

- **White-box & Black-box Policy Parity**:
  - White-box orchestrations (ReAct, Reflexion, Adaptive Model Routing, Bounded ToT/Quorum, Skill activation) can be authored directly in `.ilvm` (using `opaque`, `map`, `hidden/reveals`, `secret<T>`, `quorum`, `compose` Assume-Guarantee) and compiled to Rust with 6 verified composition guarantees: **budget conservation**, **shield lattice monotonicity**, **termination/non-Zeno**, **parallel non-interference**, **fail-closed `Ambiguous` propagation**, and **orphan cancellation**.
  - Black-box external harnesses (Claude Code / Codex / OpenCode via ACP) plug in as `OpaquePolicy` leaves under the exact same `Meta-Shield` and can even be composed inside higher-level `.ilvm` topologies.

- **100% Stateless Loop (`EventIngress` / `EventSink` + Hot In-Memory Wait) & Polyglot Core**:
  - Decoupling **Loop ⊥ Control Plane** (leases, scheduling, auth, metering) and **Loop ⊥ Transport/Communication** (EventLog push/pull, SSE, queues, MCP/Sandbox workers) reduces the Agent Loop itself to a **100% stateless pure reducer** (`reconstruct_episode` + `reduce_stateless_step` in `crates/openma-core/src/pomdp/mod.rs`):
    - **EventIngress** pushes/reads immutable `History` entries (`SessionDoorbell` in-RAM channel, SSE/WS, Queue, or SQL delta poll).
    - **EventSink** commits declarative next-events via epoch-fenced SQL CAS (`StoragePort` / HTTP / D1 batch).
  - **Dual-Mode Shell Optimization (Zero Change to the Loop)**:
    - *Hot In-Memory Wait (Resident Host / SessionDO)*: stays warm in RAM watching `EventIngress` for fast tools (`tool_search`, `read_file`, sub-second MCP/sandbox calls) so consecutive steps execute in microseconds with zero reload.
    - *Cold Hibernation (`RequiresAction`, NOT Timeout)*: when `hot_wait_window` expires (slow MCP, `custom_tool` / OpenMatter, human approval, Serverless slice end), the shell atomically executes `park_thread_for_calls` (`WHERE applied_seq = ?`, releasing lease & RAM). Tool timeouts (`Ambiguous`) remain owned strictly by the executor/deadline watchdog. Once any isomorphic `user.*_tool_result` arrives on EventLog, `open_calls_count` hits 0 and atomically wakes the thread (`phase = 'idle'`, `ready_kind = 'immediate'`) so ANY `EpisodeController` replica resumes statelessly on a new `epoch` via `reconstruct_episode`.
  - **Runtime-Agnostic Durable `code_mode` (EventLog Replay)**:
    - Because `mcp_call`, `custom_tool`, `server_tool`, and yielded `code_mode` steps are 100% isomorphic on the EventLog, a deterministic `code_mode` sandbox (WASM / QuickJS / Python / Sandbox Worker) achieves durable execution on **any** runtime (single binary, K8s, Cloudflare Workers, Vercel) via Temporal/Restate-style EventLog memoization: each tool invocation emits deterministic `call_id = "code:{code_call_id}:step:{k}"`; completed steps replay in 0ms from EventLog `user.code_step_result` / `user.*_tool_result`, while uncompleted slow steps park cleanly into `RequiresAction` cold hibernation and resume on any node without checkpoint bloat.
  - **Polyglot Compilation (`crates/openma-wasm` + 4-Language `.ilvm` Codegen)**:
    - Ring 0 `.ilvm` protocols compile zero-dep natively to **Rust, TypeScript, Python 3 (stdlib), and Go (stdlib)** with 4-way differential parity (`scripts/polyglot-core-demo.mjs`).
    - Ring 1 full Rust `openma-core` compiles via `crates/openma-wasm` to a standalone `wasm32-unknown-unknown` binary (~470 KiB, zero `wasm-bindgen`, plain Core-WASM `openma_alloc`/`openma_dealloc`/`openma_dispatch` ABI) callable directly from Node, Bun, Browser, Cloudflare Workers, Go (`wazero`), and Python (`wasmtime`).

---

### 2.5 Language-Agnostic Environment Bond, Server Tools & TS Sandbox Bridge

- **Environment as a Bond (Cloud ≡ Self-Hosted Isomorphic)**:
  - Rust `openma-host` ships native `local`, `docker`, Self-Hosted `oma worker`, Vault Egress MITM Proxy, and `rclone-oma` storage gateway — enabling **zero-Node single-machine deployment**.
  - `bonds/env-bond-ts` wraps existing v1 TypeScript Sandbox SDK v2 adapters (E2B, Modal, Daytona, Cloudflare Sandbox, OpenSandbox, etc.) behind the language-agnostic Environment Bond wire protocol — deployed as:
    - an independent TS Worker via **CF Service Binding** on Cloudflare;
    - an independent stateless Node/Bun service on **distributed microservices**;
    - an on-demand managed **Unix-socket sidecar** on **single-machine** deployments (zero V8 embedded in Rust!).
- **First-Class Server Tools & MCP as a Bond**:
  - `web_fetch` (including optional Cloudflare `env.AI.toMarkdown`), `web_search`, and user server-side tools move out of hardcoded kernel logic into shielded **Server Tool Bonds** governed by the same permission, `allowed_hosts`, budget, and `Ambiguous` rules.
  - **MCP is a first-class Outer Bond (`BondKind::Mcp`, `bonds/mcp`)**, authored with `.ilvm` (`spec/protocols/bonds/mcp_bond_discovery.ilvm`) + Rust MCP Worker, isolated completely outside `crates/openma-core` and outside the 16+2 pure kernel tables (zero MCP SDKs/OAuth tokens/private DDL in `openma-core` or sandboxes):
    - **Private 3 Core Tables** (zero FKs, physical `pk`, `BIGINT` ms, no native JSON columns):
      1. `thread_mcp_states` (`UK(workspace_id, session_id, thread_id, server_name)`): lean thread discovery pointer (`request_id` CAS, `status`, `schema_sha256`, `frozen_schema_sha256`, `window_generation`, `cooldown_until`, `needs_reprobe`) — never pollutes hot `session_threads` or `session_events`.
      2. `mcp_tool_schemas` (`UK(workspace_id, schema_sha256)`): tenant-level content-addressed deduplicated tool schema store with 24h-throttled `last_used_at` for GC.
      3. `mcp_leases` (`UK(workspace_id, session_id, route)`): isolated MCP Worker lease with monotonic `generation` fence, monotonic `pending_demand` (CALM anti-lost-wakeup), and cryptographically isolated `scope: "mcp"` tokens.
    - **Warmup, Prompt Cache Prefix Freeze & Context-Injection Discipline**:
      1. **Async Session Warmup + 3s Grace Window**: `POST /v1/sessions` registers `thread_mcp_states(pending)` + bumps `mcp_leases.pending_demand`; ready servers execute with 0ms probe overhead, pending servers wait up to 3s before non-fatal `session.error` fallback.
      2. **Compaction-Window Monotonic Prefix Freeze + `tool_search`**: Within a `window_generation`, transient `ConnectionFailed` preserves `frozen_schema_sha256` in `tools[]` (appending a tail `availability notice` instead of busting LLM Prompt Cache); large catalogs integrate with existing `tool_search` deferred monotonic append until Compaction bumps `window_generation` or Vault credential updates invalidate `frozen_schema_sha256`.
      3. **Readonly vs Mutating Fault Split**: Readonly `tools/list` allows 3-attempt split-budget transient retry (`ECONNRESET`/timeout); mutating `tools/call` strictly forbids blind replay (`Ambiguous` fail-closed) and fast-fails `401/403`/SSRF without cooldown.
      4. **Untrusted Data Framing & Anti-Rug-Pull**: External MCP descriptions/resources/results are framed outside trusted system instructions; cross-window `schema_sha256` drift surfaces for shield policy evaluation; OAuth/Vault headers stay strictly in per-session MCP Worker memory.
- **Lightweight OpenMatter (`bonds/matter`)**: Connects via standard Session API + native `custom_tool`, retiring the v1 5-hop MCP polling bridge (`tool-bridge.ts` + `mcp-server.ts` + `session-tokens.ts` + per-session Vault) and duplicate SQLite persistence.

---

### 2.6 Plugin-First Console Architecture (`console/engine` + `console/web`)

Console v2 mirrors the backend onion while keeping all server-side logic (including any optional Cookie Auth / OIDC BFF endpoints) in Rust — **zero separate Node BFF process**:
- **`console/engine` (Browser Headless Logic Backend — ILVM TS + Effect-TS)**:
  - State machines authored in `.ilvm` (`spec/protocols/console_session_stream.ilvm`) and compiled zero-drift to TypeScript (and dual-emittable to Rust for future `oma tui` / desktop clients);
  - Structured concurrency, SSE watermark-vector `Stream`, retry `Schedule`, reactive `SubscriptionRef`, typed errors, and `Layer` dependency injection built on **Effect-TS (`effect`)** — avoiding JS↔WASM boundary serialization overhead on browser DOM/SSE updates while keeping frontend plugin authoring natively TypeScript;
  - Zero React or DOM dependencies.
- **`console/web` (Pure Presentation Shell)**:
  - Thin React 19 + Vite + Tailwind v4 renderer subscribing to `console/engine`; zero ad-hoc `useEffect` state machines.
- **First-Class Frontend Extension Points**:
  1. **`AuthPlugin`**: Supplies an `AuthService` `Effect.Layer` + login/workspace/key UI slots. Ships with minimal built-in `ApiKeyAuthPlugin`; OIDC / Enterprise SSO / Rust BFF Cookie Auth plug in externally.
  2. **`BondPlugin`**: Registers sidebar navigation, routes, Bond configuration forms, and session detail inspector panels for `OpenMatter`, `EnvironmentBond`, `ServerTool`, etc. Unused plugins are tree-shaken out of the bundle.

---

## 3. Staged Delivery Roadmap

| Stage | Scope | Exit Gate |
|---|---|---|
| **Stage 0 (This Baseline)** | Clean `v2` branch, ADR 0021, 3 `.ilvm` specs (`thread_event_log`, `environment_bond_lease`, `console_session_stream`) + `spec/ledger.ilvm`, pure Rust `openma-core` (with `wasm32` check) + `openma-storage` (4-dialect DDL + 6 CAS + InMemory oracle) + `openma-host` skeleton, `console/engine` (`ILVM` + `Effect-TS` + `AuthPlugin`/`BondPlugin`) + `console/web` dumb React 19 shell, unified `scripts/check-v2.mjs` CI gate | All `.ilvm` specs pass `--fairness weak --mutate`; zero-drift Rust & TS codegen; `cargo test --workspace`; `cargo check -p openma-core --target wasm32-unknown-unknown`; Console test/typecheck/build green |
| **Stage 1** | Real `sqlx` (PG/MySQL/SQLite) + `workers-rs` (D1/DO SQLite) implementations of the 6 CAS primitives + Differential Oracle TCK + live HTTP/SSE `openma-host` API (`axum`) | Real PG, MySQL, SQLite, and D1 targeted authority tests pass identically against InMemory oracle |
| **Stage 2** | Closed-loop `EpisodeController` (`.ilvm` Shield + `pi`-style Anthropic/OpenAI/Gemini `ModelPort` + Server Tools) + Rust native Environment Bond (`local`/`docker`/`oma worker`/Vault Proxy) + `bonds/env-bond-ts` bridge | End-to-end single-machine & distributed sessions pass black-box Conformance suite |
| **Stage 3 (Implemented)** | `openma-vercel` (stateless Function shell + `/internal/vercel/cron-tick`), `openma-worker-cf` (`wasm32`-clean Pareto optimum: millisecond-burst `SessionDO` + `max_batch_size=1` CF Queue CPU offload + atomic 6-CAS D1 batching), runtime-agnostic durable `bonds/code-mode` (`code_mode_durable.ilvm` 236 states, 6/6 mutants), lightweight 1-table `bonds/matter` Channel Bond, and upgraded Console v2 pages + 4 Bond plugins (OpenMatter, Environment, MCP, CodeMode) | All 5 `.ilvm` specs pass `--fairness weak --mutate` + untruncated cross-ring `ilvm compose`; `AX-0..AX-7` + `AX-5b` (7/7 anti-vacuity mutants); `wasm32` checks green for `openma-core`, `openma-wasm`, and `openma-worker-cf`; workspace Rust & Console suites green |
| **Stage 4 (Implemented)** | Streaming multi-provider `ModelPort` (Anthropic SSE + Prompt Cache `cache_control` breakpoints, OpenAI SSE + `include_usage`, Gemini `streamGenerateContent?alt=sse`), language-agnostic TS Environment Bond bridge (`bonds/env-bond-ts` + Rust `RemoteEnvironmentBondFactory` via `--env-bond-url`), `CodeModeBondPort` & `MatterBondPort` wired behind narrow Ring 3 ports (`AX-6`), and zero-dep black-box Conformance Suite (`conformance/run-conformance.mjs`) | Real mock-SSE tests green across Anthropic/OpenAI/Gemini; live Rust `openma-host` <-> Node `bonds/env-bond-ts` E2E & Black-Box Conformance Suites A+B+C+D green in CI |
| **Stage 5 (Implemented)** | Real PostgreSQL 16 + MySQL 8.0 Docker CI Service Container Differential Oracle TCK matrix (with MySQL 8.0 inline `INDEX` DDL parity), first-class Server Tool Bond (`bonds/server-tool`: `web_fetch`/`web_search`, DNS-rebinding SSRF shield, `allowed_hosts`, pure HTML→Markdown), Cloudflare `wrangler.toml` + `worker.mjs` & Vercel `vercel.json` deploy shells, and Console v2 OIDC/Cookie `AuthPlugin` + `ServerToolBondPlugin` | 3 CI jobs green (`Rust Core/Storage/wasm32/Conformance`, `Console v2`, and `Real PostgreSQL 16 & MySQL 8.0 Differential Oracle TCK`); 11 workspace crates `AX-0..AX-7` + `AX-5b` 0 violations |
