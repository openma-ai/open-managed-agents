# Open Managed Agents (v2)

Open Managed Agents v2 is a formally verified, single-kernel **Meta-Harness** built around a **Shielded Hierarchical C-POMDP** architecture:

- **Ring 0 (`spec/`)**: Formal protocol specs in `.ilvm`, compiled verification ledger (`spec/ledger.ilvm`), and zero-drift invariants (`spec/invariants.md`).
- **Ring 1 (`crates/openma-core`)**: Pure Sans-I/O Rust kernel (`#![forbid(unsafe_code)]`, `wasm32-unknown-unknown`-compatible) combining `.ilvm`-compiled shields/policies, formal POMDP episode loop, CMA v2 codecs, and v2 DDL contracts.
- **Ring 2 (`crates/openma-storage`)**: 16+2 lock-free v2 schema and 6 standard SQL CAS primitives shared across PostgreSQL, MySQL, SQLite, and Cloudflare D1 / SessionDO SQLite.
- **Ring 3 (`crates/openma-host`, `crates/openma-vercel`, `crates/openma-worker-cf`)**: Single Rust core deployed as a zero-Node single binary, distributed microservices (`--role=api|brain|env-bond`), native Vercel Rust Functions (`vercel_runtime`), or Cloudflare Workers (`workers-rs` DO + Queue + D1 + R2).
- **Outer Ring (`bonds/`)**: Language-agnostic wire protocols for Environment Bonds (CRI/CSI for sandboxes, incl. thin TS bridge reusing v1 cloud sandbox providers), Server Tools, Channel Bonds (lightweight OpenMatter), and pluggable Auth.
- **Plugin-First Console (`console/`)**: Headless `.ilvm` (TS) + `Effect-TS` logic backend (`console/engine`) driving a thin React 19 + Vite + Tailwind v4 shell (`console/web`) with `AuthPlugin` and `BondPlugin` extension points.

See [ADR 0021](docs/adr/0021-v2-architecture.md) for the complete architecture blueprint and [AGENTS.md](AGENTS.md) for repository invariants and merge gates.

## Quick Verification

```bash
node scripts/check-v2.mjs
```
