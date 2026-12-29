# Open Managed Agents (v2)

Open Managed Agents v2 is a formally verified, single-kernel **Meta-Harness** built around a **Shielded Hierarchical C-POMDP** architecture:

- **Ring 0 (`spec/`)**: 23 formal protocol specs in `spec/protocols/{kernel,bonds,console}/*.ilvm`, compiled verification ledger (`spec/ledger.ilvm`, 51 obligations), and zero-drift invariants (`spec/invariants.md`) — verified with exhaustive BFS, Tarjan SCC liveness, 100% mutation kill rate, Z3 `PROVED_UNBOUNDED` k-induction, and untruncated cross-ring composes.
- **Ring 1 (`crates/openma-core`, `crates/openma-wasm`)**: Pure Sans-I/O Rust kernel (`#![forbid(unsafe_code)]`, `wasm32-unknown-unknown`-clean, zero I/O or outer Bond imports) combining generated `.ilvm` FSMs, stateless Shielded POMDP reducer, CMA codecs, egress SSRF firewall (`egress.rs`), layered environment planner (`env_layers.rs`), governance/workflows, and 16+2 DDL contracts, plus a universal Core-WASM binary wrapper.
- **Ring 2 (`crates/openma-storage`)**: 16+2 lock-free v2 schema and 6 standard SQL CAS primitives (`acquireLease`, `renewLease`, `appendUserEvents`, `commitRunnerEvents`, `settleThread`, `parkThreadForCalls`) with 4-dialect parity across PostgreSQL, MySQL, SQLite, and Cloudflare D1 / SessionDO SQLite, plus Seekable Zstd cold tiering & optional Northbound OSS-First Claim-Check.
- **Ring 3 (`crates/openma-host`, `deploy/`, plus native-Rust reference shells `crates/openma-{vercel,worker-cf}`)**:
  - Single zero-Node Rust host (`openma-host --role=all|api|controller|mcp-bond|env-bond|acp`) with full `EpisodeController` bond wiring (`ServerTool`, `CodeMode`, `MCP`, `Environment`, `HostEgressProxy` + Vault Forwarding `INV-SEC4`), native Rust CRI/CSI server (`--role=env-bond`), and `CompositeAuthShell` (**API Key + OIDC JWKS `RS256`/`ES256` (`INV-SEC5`) + HS256 JWT + HttpOnly Cookie + Trusted BFF Proxy HMAC**).
  - Production cloud edge shells (`deploy/vercel` + `deploy/cloudflare` sharing zero-drift `deploy/shared/{kernel-app,controller-loop,episode-step-fsm,jwks-cache-fsm}.mjs` + `openma_wasm.wasm`) with full ILVM multi-turn inline tool execution (`ENV_BOND_URL` + SSRF-shielded `web_fetch` + `memory_*`) and WebCrypto `RS256`/`ES256` JWKS verification.
- **Outer Ring (`bonds/`)**: Peer outer Bond crates & services owning their own `.ilvm` FSMs and private tables:
  - `bonds/harbor` (Z3-proved `harbor_eval_trial.ilvm` `INV-S23` zero-leak/anti-cheat Harbor Benchmark runner for `oracle` & `agent` modes with real Docker & `ATIF-v1.6` export)
  - `bonds/env-local` (native Rust local sandbox + BuildKit/Snapshot single-flight layer cache + Ring 4 speculative CoW)
  - `bonds/env-bond-ts` (language-agnostic CRI/CSI sandbox sidecar with `DockerSandboxAdapter`, `E2BSandboxAdapter`, `DaytonaSandboxAdapter`, `MaboxSandboxAdapter` + `MaboxHttpClient`, and `GenericSandboxAdapter`)
  - `bonds/mcp` (EventLog-decoupled MCP Worker + 3 private tables + prompt-cache prefix freeze)
  - `bonds/code-mode` (runtime-agnostic durable EventLog replay + `code_mode_durable.ilvm`)
  - `bonds/matter` (1-table Channel Bond for Feishu/Slack/GitHub)
  - `bonds/server-tool` (SSRF-shielded `web_fetch`/`web_search` + pure HTML-to-Markdown)
  - `bonds/acp-bridge` (stdio ACP v1 bridge)
- **Developer SDK, CLI & Plugin-First Console (`packages/`, `console/`)**:
  - `packages/sdk` (`@open-managed-agents/sdk`: zero-dep typed Web-Standard HTTP + SSE async-generator client) & `packages/cli` (`oma` CLI for agents, sessions, Harbor evals, and v1→v2 SQLite/PG/MySQL migration)
  - `console/engine` (headless `.ilvm` + `Effect-TS` logic) + `console/web` (thin React 19 + Vite + Tailwind v4 shell with pluggable `AuthPlugin`s and `BondPlugin`s)
- **Black-Box Conformance, Stress Benchmarks, Harbor Evals & v1→v2 Migration**:
  - `conformance/run-conformance.mjs` & `conformance/llm-oracle/run-llm-oracle.mjs` (130+ streaming SDK oracle parity checks)
  - `scripts/bench-sandbox-and-host.mjs` (concurrent Single-Flight layer storm, live Rust SQLite 6-CAS throughput, and live Docker `--network none` isolation benchmark)
  - `bonds/harbor/test/harbor-e2e.test.mjs` (live Rust + live Docker `alpine:3.20` Harbor Oracle & Agent E2E)
  - `scripts/migrate-v1-to-v2.mjs` (`sqlite`, `--emit-sql --dialect postgres|mysql`) & [Migrating from v1 to v2](docs/migrating-v1-to-v2.md)

See [ADR 0021](docs/adr/0021-v2-architecture.md) for the architecture blueprint, [docs/migrating-v1-to-v2.md](docs/migrating-v1-to-v2.md) for the v1→v2 cutover runbook, and [AGENTS.md](AGENTS.md) for mandatory invariants and merge gates.

## Quick Verification & Tools

```bash
# Full Five-Ring verification gates (23 ILVM specs, mutation, compose, ledger, Rust, wasm32, oracle, Console)
node scripts/check-v2.mjs

# Live Harbor benchmark evaluation (oracle & agent modes, real Docker with --require-docker)
node bonds/harbor/test/harbor-e2e.test.mjs

# OIDC JWKS (RS256/ES256 + key rotation) + @open-managed-agents/sdk + oma CLI E2E
node packages/sdk/test/sdk-cli-jwks-e2e.test.mjs

# Real sandbox & Rust SQLite 6-CAS stress benchmark
node scripts/bench-sandbox-and-host.mjs

# Dry-run, SQLite migration, or PostgreSQL/MySQL SQL script emission
node scripts/migrate-v1-to-v2.mjs --from /path/to/v1.sqlite --dry-run
node scripts/migrate-v1-to-v2.mjs --from /path/to/v1.sqlite --to /path/to/v2.sqlite --verify
node scripts/migrate-v1-to-v2.mjs --from /path/to/v1.sqlite --emit-sql /tmp/v2-pg.sql --dialect postgres

# Live Headless Chrome CDP E2E (Console Web <-> Rust openma-host)
node console/web/test/browser-cdp-e2e.mjs

# Official @anthropic-ai/sdk black-box drop-in conformance (Rust Host + Cloud Hono/WASM)
node conformance/anthropic-sdk-blackbox.mjs

# Real-LLM Harbor benchmark runner (or offline --self-test)
node scripts/run-harbor-real-llm.mjs --self-test
# ANTHROPIC_API_KEY=... node scripts/run-harbor-real-llm.mjs --provider anthropic --model claude-sonnet-4-6 --task bonds/harbor/fixtures/fix-calc-bug

# One-command Self-Hosted Production Stack (PostgreSQL 16 + env-bond + openma-host + Console Web)
OPENMA_API_KEY=oma_dev_local docker compose up -d --build
```
