# Open Managed Agents v2 — Agents Guide

This branch (`v2`) is a clean-slate rewrite of Open Managed Agents. Every architectural rule below is a mandatory merge gate enforced by `scripts/check-v2.mjs` and CI.

---

## 1. Five-Ring Onion & Dependency Direction

```text
spec/protocols/{kernel,bonds,console}/ (Ring 0: .ilvm specs & ledger)
  ↓ codegen (zero-drift)
crates/openma-core/ + openma-wasm/ (Ring 1: Pure Sans-I/O Rust, wasm32-clean, #![forbid(unsafe_code)])
  ↑
crates/openma-storage/ (Ring 2: 6 SQL CAS primitives + InMemory oracle + PG/MySQL/SQLite/D1)
  ↑
crates/openma-{host,vercel,worker-cf}/ (Ring 3: Runtime shells + narrow Bond ports)
  ↕ language-agnostic wire protocols & EventLog
bonds/{env-local,mcp,...} & console/* (Outer Ring: Environment/MCP/ServerTool/Channel/Auth plugins)
```

### Non-Negotiable Core Rules
1. **`crates/openma-core` MUST stay 100% pure Sans-I/O and Bond-agnostic**: never import `tokio`, `sqlx`, `reqwest`, `std::fs`, `std::net`, `std::time::SystemTime`, random sources, or any outer Bond private tables/crates (`bonds/*`). It MUST compile cleanly for `wasm32-unknown-unknown`.
2. **Zero-drift ILVM codegen**: every `.ilvm` protocol in `spec/protocols/{kernel,bonds,console}/` MUST pass `ilvm check --fairness weak` (untruncated, 0 violations) and anti-vacuity `ilvm check --fairness weak --mutate`. Generated Rust (`crates/openma-core/src/generated/*_v1.rs`, `bonds/*/src/generated/*_v1.rs`) and TypeScript (`console/engine/src/generated/*_v1*.ts`, emitted with `--adapter effect`) MUST match `ilvm build` byte-for-byte.
3. **Compiled Ledger SSoT**: `spec/ledger.ilvm` is the single source of truth for `INV-S*`, `INV-L*`, and `INV-SEC*`. `spec/invariants.md` is strictly auto-generated (`ilvm build spec/ledger.ilvm --emit markdown --out spec/invariants.md`).

---

## 2. Database & Storage Discipline

1. **Pure Kernel Tables (16 + 2)**: Auth (`tenants`, `api_keys`), `http_idempotency`, `model_providers`, Environment Bond (`env_templates`, `env_instances`, `env_leases`), MCP Bond (`thread_mcp_states`, `mcp_tool_schemas`, `mcp_leases`), and Channel Bond tables live **outside** the pure kernel schema and outside `crates/openma-core`.
2. **Surrogate `pk` Iron Rule**: Every business table carries an auto-increment physical `pk`. **`pk` is strictly physical storage hygiene and MUST NEVER be used in domain logic, ordering, or cursors.**
   - Single-thread order/cursor: `(thread_id, thread_seq)` (gap-free per thread).
   - Cross-thread session delta cursor: per-thread watermark vector `{ [thread_id]: thread_seq }`, exposed externally as a CMA-compatible opaque `page` / `next_page` cursor (`oma_p1_...`).
   - Streaming & transport parity: uniform **HTTP + SSE (backlog drain + live tail)** across all runtimes (local host, Cloudflare Workers, Vercel Serverless); **zero WebSocket**.
   - Resource/display ordering: `(created_at_ms, id)`.
3. **Zero Foreign Keys**: `FOREIGN KEY` / `REFERENCES` are prohibited across all dialects (PG, MySQL, SQLite, D1).
4. **Zero `FOR UPDATE` & Zero `changes()` Overflow Hacks**: All concurrency control uses the 6 standard SQL CAS primitives (atomic `UNIQUE` + `NOT NULL` subquery epoch guards) shared identically across PG, MySQL, SQLite, and Cloudflare D1 `db.batch()`.
5. **All Supported Backends Gate**: Core storage changes must preserve dialect parity across PostgreSQL, MySQL (`VARCHAR(191) utf8mb4_bin`), SQLite, and Cloudflare D1 / SessionDO SQLite.

---

## 3. Shielded POMDP Meta-Harness Naming Boundary

- **External Wire API & DB Schema**: Standard CMA product terms (`sessions`, `agents`, `events`, `tools`, `skills`, `vaults`, `memory_stores`, `bonds`).
- **Internal Loop Kernel (`crates/openma-core/src/pomdp/`)**: Pure decision-theory & control-theory terms (`Episode`, `History`, `Belief`, `BeliefEstimator`, `Priors`, `Option`, `Policy`, `Action`, `Observation`, `Shield`, `Environment`, `GoalCriterion`, `Budget`, `OpaquePolicy`). Never leak colloquial chat/turn/sandbox jargon into `pomdp/`.
- **Closed-Loop Control Triad (`Controller ↔ Actuator ↔ Environment`)**:
  - **Ring 3 Control Plane**: `EpisodeController` (`crates/openma-host/src/controller/mod.rs`, `--role=controller`), composing `BeliefEstimator + Policy(π) + Shield` over the EventLog.
  - **Outer Ring Execution/Sensing Plane**: `Actuator` (realized as protocol plugins / `Bond`s: Environment, MCP, Channel, ServerTool, CodeMode) applying `Action`s to and collecting `Observation`s from external `Environment`s. Never use anthropomorphic `Brain`/`Hand` terms in specs or code.

---

## 4. Console v2 Plugin Architecture

- **`console/engine`**: Headless logic backend built on `.ilvm`-generated TypeScript FSMs + `Effect-TS` (`Stream`, `SubscriptionRef`, `Schedule`, `Layer`). Zero React imports.
- **`console/web`**: Pure presentation shell (React 19 + Vite + Tailwind v4). Zero raw `useEffect` state machines or ad-hoc `fetch` races.
- **First-Class Plugin Extension Points**:
  - `AuthPlugin`: Built-in minimal `ApiKeyAuthPlugin`; external OIDC / Enterprise SSO / Better Auth plug in via `Effect.Layer` + UI slots.
  - `BondPlugin`: `OpenMatter`, `EnvironmentBond`, `ServerTool` plug in via nav/route/session-inspector/config slots.
