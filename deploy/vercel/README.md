# Open Managed Agents v2 — Vercel Serverless Function Deployment Shell

This directory pairs with Ring 3 crate [`crates/openma-vercel`](../../crates/openma-vercel/Cargo.toml) to deploy OpenMA v2 as a stateless Rust Serverless Function backed by PostgreSQL or MySQL (`OPENMA_DB_URL`).

## Environment Variables

- `OPENMA_DB_URL`: PostgreSQL (`postgres://...`) or MySQL (`mysql://...`) connection string.
- `OPENMA_WORKSPACE_ID`: Default workspace identifier (optional, defaults to `default`).
- `CRON_SECRET`: Shared bearer token protecting `/internal/vercel/cron-tick`.

## Execution Model

1. HTTP ingress (`POST /v1/sessions`, `POST /v1/sessions/{id}/events`) appends to the EventLog via lock-free SQL CAS #3 (`append_user_events`) and returns immediately.
2. Scheduled Cron (`vercel.json` -> `/internal/vercel/cron-tick`) or webhook triggers invoke `VercelStatelessStepHandler::run_cron_tick()`, claiming ready threads via lock-free CAS #1 (`acquire_lease`), executing one stateless Ring 1 POMDP step (`reduce_stateless_step`), and parking slow calls into Cold Hibernation (`RequiresAction`) without holding serverless wall-clock duration.
