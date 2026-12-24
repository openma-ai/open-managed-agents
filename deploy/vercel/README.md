# Open Managed Agents v2 — Unified Vercel Deployment (Console Web SPA + Serverless API)

Deploys OpenMA v2 as a **single same-origin Vercel project** combining:
- **Console Web SPA** (`public/`, built from [`console/web`](../../console/web/package.json) with `VITE_OPENMA_API_URL=same-origin`, powered by `.ilvm` FSMs + Effect-TS CMA `page`/`next_page` + `/events/stream` SSE drain)
- **Ring 1 Pure Rust WASM API** (`api/openma.mjs` + `src/openma_wasm.wasm`, built from [`crates/openma-wasm`](../../crates/openma-wasm/Cargo.toml))
- **Vercel Postgres / Marketplace Neon Postgres** (`POSTGRES_URL`, `POSTGRES_URL_NON_POOLING`, `DATABASE_URL`, or `OPENMA_DB_URL`) using the exact 6 lock-free SQL CAS primitives + `CommitCompactionBase` guard (`src/pg-cas.mjs`), auto-bootstrapping all 16+2 kernel tables from WASM DDL on cold start
- **Stateless Controller Execution** via `@vercel/functions` `waitUntil` + `/internal/vercel/cron-tick` liveness fallback (zero WebSocket)

(For native Rust Axum deployments, see Ring 3 crate [`crates/openma-vercel`](../../crates/openma-vercel/Cargo.toml).)

## Environment Variables

- `POSTGRES_URL` / `DATABASE_URL` / `OPENMA_DB_URL`: PostgreSQL connection string (automatically injected when connecting a Vercel Marketplace Postgres store via `vercel install` / `vercel storage connect`).
- `OPENMA_API_KEY`: Operator API key (defaults to `oma_dev_local` for smoke tests).
- `OPENMA_WORKSPACE_ID`: Default workspace identifier (optional, defaults to `default`).
- `CRON_SECRET`: Optional bearer token protecting `/internal/vercel/cron-tick`.

## Build & Deploy

```bash
# 1. Build Ring 1 openma_wasm.wasm + zero-drift Postgres DDL + Console Web SPA (`public/`)
node deploy/vercel/build-wasm.mjs && node deploy/vercel/build-console.mjs

# 2. Verify locally
node deploy/vercel/test-local.mjs

# 3. Link & deploy unified Console + API to Vercel (with Vercel Postgres attached)
npx vercel deploy --cwd deploy/vercel --prod

# 4. Run live black-box E2E + WASM benchmark conformance suite
node deploy/vercel/test-live.mjs https://<your-project>.vercel.app <api-key>
```
