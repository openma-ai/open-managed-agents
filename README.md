# Open Managed Agents (v2)

Open Managed Agents v2 is a formally verified, single-kernel **Meta-Harness** built around a **Shielded Hierarchical C-POMDP** architecture:

- **Ring 0 (`spec/`)**: Formal protocol specs in `spec/protocols/{kernel,bonds,console}/*.ilvm`, compiled verification ledger (`spec/ledger.ilvm`), and zero-drift invariants (`spec/invariants.md`).
- **Ring 1 (`crates/openma-core`, `crates/openma-wasm`)**: Pure Sans-I/O Rust kernel (`#![forbid(unsafe_code)]`, `wasm32-unknown-unknown`-compatible) combining the kernel `.ilvm` FSM, 100% stateless Shielded POMDP reducer, CMA v2 codecs, and 16+2 DDL contracts, plus a universal Core-WASM binary wrapper.
- **Ring 2 (`crates/openma-storage`)**: 16+2 lock-free v2 schema and 6 standard SQL CAS primitives (`acquireLease`, `renewLease`, `appendUserEvents`, `commitRunnerEvents`, `settleThread`, `parkThreadForCalls`) shared across PostgreSQL, MySQL, SQLite, and Cloudflare D1 / SessionDO SQLite.
- **Ring 3 (`crates/openma-host`, `crates/openma-vercel`, `crates/openma-worker-cf`)**: Single Rust core deployed as a zero-Node single binary, distributed microservices (`--role=all|api|controller|mcp-bond|env-bond`), native Vercel Rust Functions (`vercel_runtime`), or Cloudflare Workers (`workers-rs` DO + Queue + D1 + R2).
- **Outer Ring (`bonds/`)**: Peer outer Bond crates & services owning their own `.ilvm` FSMs and private tables — `bonds/mcp` (EventLog-decoupled MCP Worker + 3 private tables), `bonds/env-local` (native Rust local sandbox with ILVM RV), `bonds/env-bond-ts` (language-agnostic TypeScript CRI/CSI sandbox bridge for E2B/Modal/Daytona/CF Sandbox via HTTP sidecar or CF Service Binding), `bonds/code-mode` (runtime-agnostic durable EventLog replay + ILVM `code_mode_durable` FSM), `bonds/matter` (lightweight 1-table Channel Bond replacing v1's 5-hop MCP bridge), and `bonds/server-tool` (SSRF-shielded `web_fetch`/`web_search` + pure HTML-to-Markdown).
- **Deploy Shells (`deploy/`)**: Ready-to-wire `deploy/cloudflare/` (`wrangler.toml` + `SessionDO` + `max_batch_size=1` CF Queue + D1/R2) and `deploy/vercel/` (`vercel.json` + cron tick).
- **Black-Box Conformance (`conformance/`)**: Language-agnostic HTTP/SSE & Environment Bond CRI/CSI conformance runner (`conformance/run-conformance.mjs`) validating live cross-language Rust Host ↔ TS Bond interoperability and 4-dialect DDL invariants.
- **Plugin-First Console (`console/`)**: Headless `.ilvm` (TS) + `Effect-TS` logic backend (`console/engine`) driving a thin React 19 + Vite + Tailwind v4 shell (`console/web`) with `AuthPlugin` and `BondPlugin` extension points.

See [ADR 0021](docs/adr/0021-v2-architecture.md) for the complete architecture blueprint and [AGENTS.md](AGENTS.md) for repository invariants and merge gates.

## Quick Verification

```bash
node scripts/check-v2.mjs
```
