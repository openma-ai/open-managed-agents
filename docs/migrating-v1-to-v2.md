# Migrating from Open Managed Agents v1 to v2

Open Managed Agents **v2** replaces v1's 160+ TypeScript monorepo packages and multi-DB Drizzle sprawl with a formally verified Five-Ring Onion architecture:

- **12 Rust crates** (`openma-core` `#![forbid(unsafe_code)]`, `wasm32`-clean + `openma-storage` + `openma-host` / `openma-vercel` / `openma-worker-cf` + 6 peer Outer Bonds)
- **23 formally verified `.ilvm` protocols** (51 compiled ledger obligations in `spec/ledger.ilvm`, 100% mutation kill rate, Z3 `PROVED_UNBOUNDED`, untruncated cross-ring composes)
- **16 + 2 Pure Kernel SQL tables** with identical lock-free 6-CAS semantics across **PostgreSQL, MySQL, SQLite, and Cloudflare D1 / SessionDO SQLite** (zero `FOREIGN KEY`, zero `FOR UPDATE`, zero WebSockets)
- **3-runtime HTTP + SSE parity**: Rust `openma-host` ≡ Vercel Serverless ≡ Cloudflare Workers (`deploy/shared/kernel-app.mjs` + `openma_wasm.wasm`)
- **Plugin-first Console v2**: Headless ILVM + Effect-TS (`console/engine`) strictly separated from a thin React 19 presentation shell (`console/web`)

---

## 1. v1 → v2 Feature & Parity Audit

| Domain | v1 (`main`) | v2 (`v2`) | Status |
| :--- | :--- | :--- | :--- |
| **Agents & Revisions** | `managed_agents`, `managed_agent_versions` | `agents`, `agent_versions` (`POST/GET/PATCH/archive/versions`) | **100% Parity** |
| **Sessions, Resources & ATIF Trajectory** | `managed_sessions`, `session_resources`, trajectory export | `sessions`, `/resources`, `/trajectory?format=atif\|oma` | **100% Parity** |
| **Multi-Thread EventLog & SSE** | `managed_session_events` + `managed_session_threads` + WebSocket/SSE | Gap-free `(thread_id, thread_seq)` + opaque CMA `page`/`next_page` + uniform HTTP+SSE (`event_deltas[]`) | **100% Parity + Formally Proved** |
| **Sub-Agents & Callable Agents** | `session-subagents` | ILVM `subagent_delegation` (`INV-S4`, `INV-L13`), parent-interrupt orphan cancellation | **100% Parity + Formally Proved** |
| **Independent Outcome Grader** | `session-outcomes` (`user.define_outcome`) | ILVM `outcome_evaluation` (`INV-S16`, `INV-L14`), isolated read-only staging grader | **100% Parity + Formally Proved** |
| **Compaction & OSS-First Tiering** | Synchronous compaction / DB-only hot rows | Hybrid Async Compaction (`INV-S11`) + Seekable Zstd Cold Tiering (`INV-S14`) + Northbound OSS-First Claim-Check | **Upgraded** |
| **Environments & Layered Image Builds** | `managed_environments`, ad-hoc startup | First-class `environments` + `environment_builds` (`INV-S19`), Single-Flight Sandbox-Native / BuildKit / Snapshot DAG | **Upgraded** |
| **Sandbox Providers & Egress Security** | 9 TS adapter packages + `sandbox-egress` / `vault-forward` | `bonds/env-local` (Rust + Ring 4 CoW) + `bonds/env-bond-ts` (`DockerSandboxAdapter`, `E2BSandboxAdapter`, `DaytonaSandboxAdapter`, `MaboxSandboxAdapter` + `MaboxHttpClient`, `GenericSandboxAdapter`) + Host-Side `HostEgressProxy` (`INV-SEC4`, zero secrets in sandbox) | **Upgraded + Z3 Proved** |
| **Vaults & Envelope Crypto** | `managed_vaults`, `managed_credentials` | AES-256-GCM 2-tier DEK + multi-KEK rotation + AAD binding (`INV-SEC3`) + host-side forwarding (`INV-SEC4`) | **Upgraded + Z3 Proved** |
| **Memory Stores & Audit Redaction** | `managed_memory_stores`, `managed_memories`, `managed_memory_versions` | Strong-consistent CAS versions + absorbing redaction tombstones (`INV-S12`) | **100% Parity + Formally Proved** |
| **Skills & Files** | `managed_skills`, `managed_skill_versions`, `managed_files` | Content-addressed blob keys + SHA-256 versions + inline/OSS payload | **100% Parity** |
| **MCP Discovery & Execution** | `packages/mcp`, `mcp-access-loss` | EventLog-decoupled `bonds/mcp` (3 private tables, prompt-cache prefix freeze, 401 instant recovery, `INV-S8`) | **Upgraded + Formally Proved** |
| **Durable Code Mode & Server Tools** | Built-in tools | Peer `bonds/code-mode` (`INV-S9`) + SSRF-shielded `bonds/server-tool` | **Upgraded + Formally Proved** |
| **Governance, Usage & CMA Workflow Runs** | `quotas`, `usage_events`, Open Issue #400 | Fixed-point picodollar `usage_events`, white-box pricing, workspace quota (`402`/`429`), pluggable `AdmissionHookPort`, Z3-proved `workflow_runs` (`INV-S20`) | **Upgraded (closes #400)** |
| **Auth & Console** | Better Auth coupled into app + React `useEffect` state | Pluggable `CompositeAuthShell` (API Key + **OIDC JWKS `RS256`/`ES256` (`INV-SEC5`)** + HS256 JWT + HttpOnly Cookie + Trusted BFF Proxy HMAC) + Headless ILVM Effect-TS `console/engine` + thin React 19 `console/web` | **Upgraded + Z3 Proved** |
| **Harbor Benchmarks & Evals** | `harbor-tasks`, `eval-core`, `evals-runner`, `evals-store` | Z3-proved `harbor_eval_trial.ilvm` (`INV-S23`) + zero-dep `bonds/harbor` (`oracle` & `agent` modes, live Docker + `ATIF-v1.6` + `eval_run` persistence) | **Upgraded + Z3 Proved** |
| **SDK & CLI** | `packages/sdk`, `packages/cli` | Zero-dep `@open-managed-agents/sdk` (HTTP + SSE async generator) & `oma` CLI (`packages/cli`) | **100% Parity** |
| **Channel Bridges (Feishu/Slack/GitHub)** | `packages/feishu`, `slack`, `github` (5-hop bridge) | Lightweight 1-table `bonds/matter` (`POST /v1/bonds/matter/inbound`) | **Simplified Outer Bond** |
| **Legacy / Deferred v1 Optional Modules** | `managed_deployments`, `managed_dreams`, `managed_tunnels`, `openai-agents-compat`, `browser-harness` | Intentionally kept outside Pure Kernel; deployable as optional Outer Bonds or separate sidecars | **Optional / Out-of-Kernel** |

---

## 2. Database Schema Mapping (`v1 → v2`)

Use the zero-dependency migrator [`scripts/migrate-v1-to-v2.mjs`](../scripts/migrate-v1-to-v2.mjs) (Node 22+ built-in `node:sqlite`):

| v1 SQLite Table | v2 Kernel Table | Transformation Notes |
| :--- | :--- | :--- |
| `managed_agents` | `agents` | Preserves `workspace_id`, `agent_id`, `name`, `latest_version`, `archived_at_ms` |
| `managed_agent_versions` | `agent_versions` | Extracts `provider`, `model`, `harness`, `spec_json` from v1 `document` |
| `managed_sessions` | `sessions` | Preserves `environment_id` inside `config_json`; maps archived rows to `status = 'terminated'` |
| `managed_session_events` + `managed_session_threads` | `session_events` + `session_threads` + `session_thread_leases` | Re-sequences sparse v1 `event_seq` into strictly gap-free `(thread_id, thread_seq = 1..N)` and materializes scalar thread heads + `epoch = 0` leases |
| `managed_vaults` | `vaults` | Maps `display_name` → `name` |
| `managed_credentials` | `credentials` | Wraps v1 `sealed_document` with `v1_legacy:` prefix (re-seal under v2 KEK after cutover!) |
| `managed_skills` + `managed_skill_versions` | `skills` + `skill_versions` | Computes SHA-256 of archive blobs and assigns canonical `blob_key` |
| `managed_files` | `files` | Maps metadata + `blob_key` + `sha256` |
| `managed_memory_stores` / `managed_memories` / `managed_memory_versions` | `memory_stores` / `memories` / `memory_versions` | Strictly enforces `INV-S12` (`redacted_at_ms IS NOT NULL => inline_content = NULL, content_sha256 = NULL`) |
| `managed_environments` | `bonds` (`kind = 'environment_template'`) | Preserves networking policy, packages, and `_oma.sandbox_image` outside kernel tables |
| `usage_events` | `usage_events` | Maps `tenant_id` → `workspace_id` and token/cost counts into fixed-point ledger |

---

## 3. Zero-Downtime Cutover Runbook

### Step 1: Dry-Run Audit (Zero Writes)
```bash
node scripts/migrate-v1-to-v2.mjs --from /var/lib/openma/v1.sqlite --dry-run
```
Review row counts, any skipped legacy non-kernel tables (`managed_dreams`, `managed_tunnels`, `managed_deployments`), and the Vault credential re-seal advisory.

### Step 2: Execute Migration + Post-Migration Invariant Verification
```bash
# SQLite target (with automatic invariant verification)
node scripts/migrate-v1-to-v2.mjs \
  --from /var/lib/openma/v1.sqlite \
  --to /var/lib/openma/v2.sqlite \
  --verify

# PostgreSQL / MySQL target (emits verified idempotent transactional SQL script)
openma-host --emit-ddl postgres > v2-schema-pg.sql
node scripts/migrate-v1-to-v2.mjs \
  --from /var/lib/openma/v1.sqlite \
  --emit-sql v2-data-pg.sql \
  --dialect postgres
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f v2-schema-pg.sql -f v2-data-pg.sql
```
`--verify` asserts all 18 v2 tables exist, zero foreign keys exist, every migrated thread has gap-free `1..applied_seq` sequences in `session_events`, and zero redacted `memory_versions` retain plaintext or SHA-256 digests.

### Step 3: Boot v2 Host & Verify Readback
```bash
OPENMA_API_KEY="oma_prod_..." \
OPENMA_AUTH_JWT_SECRET="<256-bit-secret>" \
OPENMA_AUTH_JWT_ISSUER="https://sso.example.com" \
OPENMA_AUTH_JWT_AUDIENCE="openma-console" \
OPENMA_VAULT_MASTER_KEY="<64-hex-chars>" \
openma-host --role all --db sqlite:///var/lib/openma/v2.sqlite --env-bond-url http://127.0.0.1:4100
```

### Step 4: Re-Seal Legacy Vault Credentials (`INV-SEC3`)
Any credential migrated with `kind = "v1_legacy_sealed"` (`v1_legacy:...` ciphertext) should be re-upserted via `POST /v1/vaults/:vault_id/credentials` so it is sealed under v2's AES-256-GCM 2-tier DEK envelope with tenant/vault/credential AAD binding.

### Step 5: Configure Console v2 Auth Plugin
- **API Key**: `?auth=apikey` (or `VITE_OPENMA_AUTH_MODE=apikey`)
- **OIDC PKCE (`S256`)**: `VITE_OPENMA_AUTH_MODE=oidc`, `VITE_OPENMA_OIDC_ISSUER`, `VITE_OPENMA_OIDC_CLIENT_ID`
- **Better Auth / BFF HttpOnly Cookie**: `VITE_OPENMA_AUTH_MODE=bff`, `VITE_OPENMA_BFF_URL` (backend validates either HS256 `Cookie: better-auth.session_token=<jwt>` via `OPENMA_AUTH_JWT_SECRET` or signed BFF reverse-proxy headers via `OPENMA_AUTH_PROXY_SECRET`)

### Step 6: Rollback Plan
v1's database file (`/var/lib/openma/v1.sqlite`) is opened **strictly read-only** (`{ readOnly: true }`) by `migrate-v1-to-v2.mjs` and is never mutated. Rolling back before traffic cutover requires only pointing traffic back at the v1 service.

---

## 4. Main-Branch Cutover Readiness Checklist

- [x] Full CMA v1 HTTP + SSE API parity verified across Rust `openma-host`, Vercel Serverless, and Cloudflare Workers
- [x] All 21 `.ilvm` protocols verified (`--fairness weak`, 100% `--mutate` kill rate, Z3 `PROVED_UNBOUNDED`, untruncated cross-ring composes)
- [x] Real executable `v1 → v2` SQLite data migrator + live Rust `openma-host` readback E2E (`node scripts/test-migrate-v1-to-v2.mjs`)
- [x] Real sandbox & control-plane integration stress harness (`node scripts/bench-sandbox-and-host.mjs`)
- [x] Live dual-cloud production deployments verified (`openma-v2-worker` on Cloudflare Workers + `openma-v2-vercel` on Vercel)
- [ ] Optional: If your deployment relies on v1-only `managed_deployments` / `managed_tunnels` / `openai-agents-compat`, keep those behind an outer routing gateway until migrated to Outer Bonds.
