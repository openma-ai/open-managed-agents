# MCP & Vault Credential Architecture

> Where do credentials live, who can see them, and how do MCP / outbound HTTPS calls get authenticated.

## TL;DR

OMA cleanly separates **non-secret Environment plain `env`** from **Vault credentials**, matching the **OpenAI Agents API** reference split while staying 100% compatible with Anthropic's **Claude Managed Agents (CMA)** wire schema:

- **Plain environment variables** (`Environment._oma.env` in CMA, `environment.env` on OpenAI `type: "openai_hosted"` sessions, or `RuntimeEnvironmentExtensionPort` on self-hosted workers) inject **real string values** directly into the sandbox process environment so agent code can read configuration like `NODE_ENV` or `APP_REGION`. Reserved names (`PATH`, `CODEX_*`, `OPENAI_API_KEY`, `OMA_*`, proxy & CA variables) and names overlapping attached Vault credentials are rejected with `400`.
- **Vault credentials** (`static_bearer`, `mcp_oauth`, `environment_variable`, `cap_cli`) are the single source of truth for upstream secrets. Plaintext secrets **never enter the sandbox**: `environment_variable` and `cap_cli` inject only opaque `oma_vault_*` placeholders substituted at outbound egress on `networking.allowed_hosts` (failing closed with `400` when egress substitution is unavailable), while MCP requests route through the trusted gateway which overwrites any caller-supplied `Authorization`.

This mirrors [Anthropic Managed Agents' "credential proxy outside the harness"](https://www.anthropic.com/engineering/managed-agents) pattern — a prompt-injected agent has no credential to leak because there isn't one in its address space.

Harness-in-sandbox ACP agents that call model providers use the same Work
`sessions_token` against `/v1/oma/inference-proxy/<session>/…` (OpenAI-compatible
subpaths). The control plane resolves the session agent's model card and signs
the upstream request; the sandbox receives only `HOSTED_INFERENCE_URL` and
`HOSTED_INFERENCE_TOKEN` (Harbor Hub credential-proxying shape), not
`DEEPSEEK_API_KEY` / `OPENAI_API_KEY`.

The official self-hosted Work `sessions_token` is used as the in-sandbox MCP
gateway capability. It is safe only with all of these invariants:

- it is sent in `Authorization`, never a URL, checkpoint, log field, or MCP
  upstream header;
- its sealed claims bind workspace, environment, Session, Work, issue time and
  expiry;
- every request is checked against the current stored Work claim, including
  exact token equality and heartbeat TTL;
- the path is limited to that Session's events/resources and
  `/v1/oma/mcp-proxy/{session}/{server}` and
  `/v1/oma/inference-proxy/{session}/…` (OpenAI-compatible model calls);
- a reclaim rotates the token, so an old sandbox fails before Vault lookup;
- the gateway resolves `server` from the Session snapshot and `vault_ids`; the
  token is not a general Vault-read credential.

This limits authority; it does not make a compromised active sandbox harmless.
While its Work lease is current, it can call the allowed Session/MCP routes.
Rate limits and destination policy remain necessary blast-radius controls.

## Current enforcement status

| Path | Status | Boundary |
|---|---|---|
| Environment plain `env` (`_oma.env`, OpenAI `environment.env`, Runtime Host `plainEnv`) | implemented (Node & Cloudflare) | Real values in sandbox; reserved names & Vault `secret_name`/`cap_cli` collisions rejected with `400` on create/update |
| Vault `environment_variable` & `cap_cli` placeholder substitution | implemented (Node & Cloudflare) | Opaque `oma_vault_*` placeholders in sandbox; real value substituted only on credential `allowed_hosts`; response headers scrubbed; fails closed with `400` when egress substitution is unavailable |
| Harness in sandbox → HTTP MCP gateway, Cloudflare and Node | implemented | current Work token + exact Session/server/Vault resolution; upstream bearer is replaced |
| Cloudflare transparent HTTP/HTTPS egress | enforced | Internet disabled, outbound handler required, complete runtime fence checked before and after Vault lookup, revoke swaps to deny handler |
| Node sandbox egress proxy (all Node providers) | best effort (`advisory`) | signed/fenced per-attempt token (`oma_sbx_`), gateway-signed leaf certs (#590), selection only in the Session's Vaults via the shared resolver; proxy environment variables are bypassable, so it injects but does not confine egress |
| E2B, Daytona, LiteBox, BoxRun, OpenSandbox, Sprites (`enforced`) | fail-closed until certified | `ManagedRuntimeHost` rejects `credentialEgress.requirement: "required"` unless a certified `enforced` `CredentialEgressPort` is supplied |

The portable policy/lifecycle contract is `CredentialEgressPort` paired with
`RuntimeEnvironmentExtensionPort` (`createRuntimeEnvironmentExtension` in
`@open-managed-agents/managed-runtime-host`); both are OpenMA Runtime Host
extensions that keep Anthropic's public CMA `Environment.config` and Work
schemas untouched. See
[`adr/0007-sandbox-credential-egress.md`](./adr/0007-sandbox-credential-egress.md).

## Architecture diagram

```
                    ┌───────────────────────────┐
                    │  Vault (D1 + KV)          │  single source of truth
                    │  type=mcp_oauth | static_bearer │
                    └──────────────┬────────────┘
                                   │ live read on EVERY call
                                   │
              ┌────────────────────▼────────────────────┐
              │   apps/main worker                       │
              │   ┌────────────────────────────────────┐ │
              │   │ resolveMcpProxyTarget              │ │  URL match (mcp_server)
              │   │ resolveOutboundCredentialByHost    │ │  hostname match
              │   │ forwardMcpProxyTarget              │ │  inject + 401-refresh
              │   └────────────────────────────────────┘ │
              │   exposes three entrypoints:             │
              │   ① HTTP /v1/oma/mcp-proxy/<sid>/<server>│
              │   ② McpProxyRpc.mcpForward (RPC)         │
              │   ③ McpProxyRpc.credentialEgress (RPC)    │
              └────┬─────────────┬────────────┬─────────┘
                   │             │            │
       ┌───────────┘             │            └───────────┐
       │ HTTP                    │ RPC                    │ RPC
       │ Bearer API/Work token   │ binding=auth           │ fenced binding
       ▼                         ▼                        ▼
  ┌──────────────┐       ┌───────────────┐       ┌────────────────────┐
  │ ACP child    │       │ Cloud DO      │       │ Sandbox container  │
  │ (user laptop)│       │ (BindingMCP   │       │ (HTTPS interceptor │
  │              │       │  Transport)   │       │  via               │
  │              │       │               │       │  inject_vault_creds)│
  └──────────────┘       └───────────────┘       └────────────────────┘
       │                         │                        │
       └─── these three layers DO NOT hold any plaintext vault credential ───┘
```

## The three callers

| Caller | What it knows | How it asks | Why |
|---|---|---|---|
| **Local-runtime ACP child** (`claude-agent-acp` spawned by the user's daemon) | `(sid, server_name, agent api key)` | HTTP `POST /v1/oma/mcp-proxy/<sid>/<server>` with its API key | Daemon already has an apiKey from `oma bridge setup`. HTTP works over the public network |
| **Self-hosted Work / harness in sandbox** | `(sid, server_name, sessions_token)` | HTTP `POST /v1/oma/mcp-proxy/<sid>/<server>` with the current Work bearer | Reuses the official Work secret; middleware verifies the current claim before routing |
| **Cloud agent DO** (cloud-side `generateText` loop) | `(tenantId, sid, server_name)` | `env.MAIN_MCP.mcpForward(...)` via Cloudflare service-binding RPC | Binding scope IS the auth — only Workers configured with `services[].entrypoint = "McpProxyRpc"` can invoke it. No apiKey to manage |
| **Cloudflare sandbox container** (transparent HTTPS) | The full upstream URL it wants to fetch — that's it | native outbound handler forwards requests to fenced `credentialEgress(...)`; only the control plane injects Vault tokens | runtime fence and forced interception are the authorization boundary |

The MCP gateway is one implementation shared by Cloudflare and Node,
`@open-managed-agents/http-routes/proxy`; each platform only injects its
stores (`McpProxyPorts`):
- `resolveMcpProxyTarget(ports, { workspaceId, sessionId, serverName })` — for MCP servers, matches by URL
- `resolveOutboundCredentialByHost(env, services, tenantId, sid, hostname)` (`apps/main/src/lib/outbound-credential.ts`) — for arbitrary HTTPS, matches by hostname
- `forwardMcpProxyTarget(ports, exchange)` — fetch upstream + auto-refresh on 401 + audit log

## OAuth refresh on 401

For legacy credentials of type `mcp_oauth`, `forwardMcpProxyTarget` automatically (managed v1 credentials refresh through the shared `ManagedCredentialResolver`):

1. First fetch with current `access_token` → upstream returns `401`
2. Drain the response body
3. Re-fetch the credential row from D1 (dedup check — see "Concurrent refresh dedup" below)
4. If D1's `access_token` matches the one we just got 401'd with: actually call `token_endpoint` with the `refresh_token`
5. Persist rotated `{access_token, refresh_token, expires_at}` back to D1 via `credentials.refreshAuthCAS` (a single canonical compare-and-swap write — no per-session snapshot mutation)
6. Retry the upstream call once with the fresh bearer

If the refresh itself fails (refresh_token revoked, scopes removed, network error), the second upstream call returns the original 401 to the caller — no false-success masking.

## Concurrent refresh dedup

When N parallel tool calls all hit their access_token's expiry in the same instant (typical at the 1h boundary mid-multi-tool conversation), all N would naively call `token_endpoint` simultaneously. For upstreams with rotating refresh_token (Linear, Notion, …) all but the first would invalidate themselves.

Mitigation: before calling `token_endpoint`, `refreshLegacyCredential` re-fetches the credential row from D1. If the live `access_token` has moved past the stale one we just got 401'd with, another in-flight call already refreshed — return the live token, skip the upstream roundtrip.

This isn't a perfect mutex — two calls re-fetching D1 BEFORE either persists will both refresh — but it cuts the race window from "every concurrent 401" to "two 401s landing in the same low single-digit ms". A perfect mutex would need a per-credential Durable Object; not built until production logs show double-refresh damage.

## Audit log

Every call through `forwardMcpProxyTarget` emits a structured log line:

```json
{
  "op": "mcp_proxy.forward",
  "caller": "http" | "rpc-mcp" | "rpc-outbound",
  "tenant_id": "...",
  "session_id": "...",
  "server": "linear",     // for MCP path; absent for outbound
  "host": "mcp.linear.app",
  "method": "POST",
  "status": 200,
  "refreshed": true | false,
  "ms": 1234
}
```

Production incident response can answer "who called what when" without per-call-site instrumentation. Refresh failures emit a separate `op: mcp_proxy.refresh_failed` line at warn level.

## What this DOESN'T cover

- **`command_secret` credentials** (e.g. `GIT_TOKEN` injected as env var on `git` commands) still flow into the sandbox container's per-command process env. The injection is AST-gated — the SDK only injects on single simple commands matching the registered prefix exactly, not on shell composition (`&&`, `;`, `|`). Casual `env | grep` from the model returns nothing. **Targeted prompt injection** that crafts single-command-form leak vectors specific to the binary (e.g. `git fetch -c http.extraHeader="x-leak: $(env)"`) can still exfiltrate. Until command_secret moves to the same out-of-sandbox proxy pattern as MCP/outbound, **don't attach high-blast-radius credentials** (org-wide GitHub PAT, prod database creds) to agents that handle untrusted input.

- **Real upstream OAuth providers** with quirks (Notion's scope-on-refresh, Slack's webhook-style auth, GitHub App installation tokens that aren't OAuth) need provider-specific handling. The current refresh path covers the standard OAuth 2.1 `grant_type=refresh_token` shape; one-off providers may need their own refresh helper.

- **Request buffering** — the credential relay buffers binary request bytes so a successful 401 refresh can replay once. Response bodies remain streams. Very large uploads need a bounded replay-storage policy.

- **Rate limiting** — there's no per-credential / per-session quota in mcp-proxy. A misbehaving agent can spam an upstream MCP server until it rate-limits the entire tenant. Future work; not currently a production blocker because OMA traffic is well below any upstream's free-tier limits.

- **The Node sandbox egress proxy is not an isolation boundary.**
  `HTTP_PROXY`/`HTTPS_PROXY` are cooperative settings; the proxy attributes a
  CONNECT to a Session (signed pass) but not to a Work generation. Use the
  HTTP MCP gateway for managed in-sandbox MCP traffic. Do not advertise
  transparent Node/Docker egress as `required` until an isolated network and a
  scoped, fenced egress adapter pass the ADR 0007 conformance matrix.

## Deploy ordering invariant

Cloud agent's `MAIN_MCP` service binding points at `managed-agents-staging#McpProxyRpc` (or the prod equivalent). Cloudflare resolves bindings at request time, so:

- **Forward**: deploy main first (entrypoint exists), then agent (binds to it)
- **Rollback**: deploy agent first (stop calling the new entrypoint), then main (safe to revert the class)

Both `.github/workflows/deploy.yml` and `deploy-lane.yml` enforce the forward order. Manual rollbacks must respect the inverse — Cloudflare doesn't enforce it.

## Testing

### Unit — `packages/http-routes/test/proxy/`

`mcp-proxy-forward.test.ts` and `legacy-credential-refresh.test.ts` drive the forward and the refresh with an injected fetch + in-memory `CredentialService`, including:

1. Happy path 200 → no refresh, no D1 write
2. 401 → refresh succeeds → retry 200 + D1 update
3. Concurrent dedup: D1 already-rotated → skip token_endpoint
4. Refresh fails (token_endpoint 400) → original 401 surfaced
5. `static_bearer` (no `.refresh` metadata) → 401 returned immediately

Runs in `<500ms`, no CF infra required.

### End-to-end — `test/fixtures/fake-oauth-mcp/`

Standalone CF Worker that plays both OAuth provider and MCP server. Deploy to a sandbox CF account, seed an `mcp_oauth` credential pointing at it, create a cloud agent + session, fire a prompt, observe the actual binding-RPC + refresh + retry chain. See the fixture's `README.md` for the full operator runbook.

The tool the fake MCP server exposes (`fake_echo`) returns the access_token used in the response text — so the e2e assertion is just "did the model see the post-refresh token in the echoed text". This is the closest we get to an OAuth-refresh production drill without burning real-provider credentials.

## References

- [Anthropic Managed Agents architecture (Anthropic Engineering)](https://www.anthropic.com/engineering/managed-agents)
- [Inside Claude Managed Agents (Pluto Security)](https://pluto.security/blog/inside-claude-managed-agents/)
- `packages/http-routes/src/proxy/` — the MCP and inference gateways shared by Cloudflare and Node
- `apps/main/src/routes/mcp-proxy.ts` — their Cloudflare composition
- `apps/main/src/index.ts` (`McpProxyRpc`) — RPC entrypoint
- `packages/mcp/src/http-client.ts` — official MCP v2 Streamable HTTP adapter
- `packages/agent-harness/src/tools.ts` — Managed Agents tool projection + lifecycle
- `apps/agent/src/oma-sandbox.ts` — sandbox HTTPS interceptor
- `apps/agent/src/runtime/sandbox.ts` (`setOutboundContext`) — interceptor binding wire-up
