# Open Managed Agents (v2)

Open Managed Agents v2 is a formally verified, single-kernel **Meta-Harness** built around a **Shielded Hierarchical C-POMDP** architecture:

- **Ring 0 (`spec/`)**: 21 formal protocol specs in `spec/protocols/{kernel,bonds,console}/*.ilvm`, compiled verification ledger (`spec/ledger.ilvm`, 47 obligations), and zero-drift invariants (`spec/invariants.md`) — verified with exhaustive BFS, Tarjan SCC liveness, 100% mutation kill rate, Z3 `PROVED_UNBOUNDED` k-induction, and untruncated cross-ring composes.
- **Ring 1 (`crates/openma-core`, `crates/openma-wasm`)**: Pure Sans-I/O Rust kernel (`#![forbid(unsafe_code)]`, `wasm32-unknown-unknown`-clean, zero I/O or outer Bond imports) combining generated `.ilvm` FSMs, stateless Shielded POMDP reducer, CMA codecs, egress SSRF firewall (`egress.rs`), layered environment planner (`env_layers.rs`), governance/workflows, and 16+2 DDL contracts, plus a universal Core-WASM binary wrapper.
- **Ring 2 (`crates/openma-storage`)**: 16+2 lock-free v2 schema and 6 standard SQL CAS primitives (`acquireLease`, `renewLease`, `appendUserEvents`, `commitRunnerEvents`, `settleThread`, `parkThreadForCalls`) with 4-dialect parity across PostgreSQL, MySQL, SQLite, and Cloudflare D1 / SessionDO SQLite, plus Seekable Zstd cold tiering & optional Northbound OSS-First Claim-Check.
- **Ring 3 (`crates/openma-host`, `crates/openma-vercel`, `crates/openma-worker-cf`, `deploy/`)**: Single Rust core deployed as a zero-Node binary (`--role=all|api|controller|mcp-bond|env-bond|acp`), Vercel Serverless, or Cloudflare Workers (`SessionDO` + `Queue` + D1 + R2) with unified Hono HTTP + SSE server (`deploy/shared/kernel-app.mjs`), host-side `HostEgressProxy` + Vault Credential Forwarding (`INV-SEC4`), and composable multi-shell Auth (`ApiKeyAuthShell` + `JwtAuthShell` + `TrustedProxyAuthShell` + `CompositeAuthShell`).
- **Outer Ring (`bonds/`)**: Peer outer Bond crates & services owning their own `.ilvm` FSMs and private tables:
  - `bonds/env-local` (native Rust local sandbox + BuildKit/Snapshot single-flight layer cache + Ring 4 speculative CoW)
  - `bonds/env-bond-ts` (language-agnostic CRI/CSI sandbox sidecar with `DockerSandboxAdapter`, `E2BSandboxAdapter`, `DaytonaSandboxAdapter`, `MaboxSandboxAdapter` + `MaboxHttpClient`, and `GenericSandboxAdapter`)
  - `bonds/mcp` (EventLog-decoupled MCP Worker + 3 private tables + prompt-cache prefix freeze)
  - `bonds/code-mode` (runtime-agnostic durable EventLog replay + `code_mode_durable.ilvm`)
  - `bonds/matter` (1-table Channel Bond for Feishu/Slack/GitHub)
  - `bonds/server-tool` (SSRF-shielded `web_fetch`/`web_search` + pure HTML-to-Markdown)
  - `bonds/acp-bridge` (stdio ACP v1 bridge)
- **Plugin-First Console (`console/`)**: Headless `.ilvm` + `Effect-TS` (`--adapter effect`) logic layer (`console/engine`: `ConsoleSessionStream`, `ConsoleAuthSession`, `ConsoleResourceSync`) cleanly separated from a thin React 19 + Vite + Tailwind v4 presentation shell (`console/web`), supporting pluggable `AuthPlugin`s (API Key, OIDC PKCE `S256`, HttpOnly Cookie BFF) and `BondPlugin`s.
- **Black-Box Conformance, Stress Benchmarks & v1→v2 Migration**:
  - `conformance/run-conformance.mjs` & `conformance/llm-oracle/run-llm-oracle.mjs` (130+ streaming SDK oracle parity checks)
  - `scripts/bench-sandbox-and-host.mjs` (concurrent Single-Flight layer storm, live Rust SQLite 6-CAS throughput, and live Docker container isolation benchmark)
  - `scripts/migrate-v1-to-v2.mjs` & [Migrating from v1 to v2](docs/migrating-v1-to-v2.md)

See [ADR 0021](docs/adr/0021-v2-architecture.md) for the architecture blueprint, [docs/migrating-v1-to-v2.md](docs/migrating-v1-to-v2.md) for the v1→v2 cutover runbook, and [AGENTS.md](AGENTS.md) for mandatory invariants and merge gates.

## Quick Verification & Tools

```bash
# Full Five-Ring verification gates (ILVM, mutation, compose, ledger, Rust, wasm32, oracle, Console)
node scripts/check-v2.mjs

# Real sandbox & Rust SQLite 6-CAS stress benchmark
node scripts/bench-sandbox-and-host.mjs

# Dry-run & execute v1 -> v2 SQLite data migration
node scripts/migrate-v1-to-v2.mjs --from /path/to/v1.sqlite --dry-run
node scripts/migrate-v1-to-v2.mjs --from /path/to/v1.sqlite --to /path/to/v2.sqlite --verify

# Live Headless Chrome CDP E2E (Console Web <-> Rust openma-host)
node console/web/test/browser-cdp-e2e.mjs
```
