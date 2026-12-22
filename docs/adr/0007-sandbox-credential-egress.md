# ADR 0007: Fenced credential egress for managed runtimes

**Status**: Accepted (2026-09-06)
**Deciders**: Engineering
**Supersedes**: the tenant-global self-host `oma-vault` lookup described in
[`mcp-credential-architecture.md`](../mcp-credential-architecture.md)
**Related**: [`0005-self-hosted-worker-runtime-resources.md`](0005-self-hosted-worker-runtime-resources.md),
[`0006-session-execution-authority.md`](0006-session-execution-authority.md)

---

## Context

The Claude Managed Agents self-hosted Environment Worker protocol assigns
work, carries a short-lived per-work Session credential, and accepts lifecycle
and Session operations. It deliberately does not standardize the worker's
sandbox provider, firewall, transparent proxy, or arbitrary credential
injection. A community Environment Worker can therefore run unchanged without
an OpenMA networking extension.

OpenMA has an additional requirement. It runs native coding agents and tools
inside mutually untrusted sandboxes while credentials remain in an OpenMA
Vault. A prompt-injected process must be able to use an approved credential for
an approved destination without reading the plaintext, replaying it from a
different Session, or bypassing the injector through a direct connection.

The legacy implementations do not meet that requirement consistently:

- Cloudflare's Sandbox outbound handler performs live Session-scoped lookup,
  but the new `ManagedRuntimeHost` never binds it. Lookup errors also fall back
  to direct egress.
- The Node `oma-vault` proxy matches the first credential for a hostname. Its
  optional tenant filter is process-global and it does not enforce the
  Session's `vault_ids`.
- Local subprocess, E2B, Daytona, LiteBox, and BoxRun adapters only publish
  `HTTP_PROXY`/`HTTPS_PROXY` and a CA path. A client can ignore those variables.
- The runtime resource fence does not currently gate credential use, so a
  stale sandbox may keep using Vault authority after its work generation is
  replaced.

The providers expose materially different wire points. Treating them all as a
boolean `supportsProxy` would overstate security:

| Provider | Strongest available wire point | Important boundary |
|---|---|---|
| Cloudflare Sandbox | host-enforced transparent HTTP/HTTPS handler plus deny-by-default Internet policy | only ports 80/443 are intercepted; disabling Internet is required to block other protocols |
| E2B Cloud/BYOC | host-enforced allow/deny, HTTP header transforms, and a fail-closed SOCKS5 TCP egress proxy | UDP/DNS/QUIC are not tunneled; open-source E2B infra does not expose the hosted egress proxy |
| Daytona | network/domain allowlist plus provider Secrets placeholder substitution | `outboundProxyUrl` alone is not a security boundary; provider Secrets are organization resources |
| BoxLite | VM-level allowlist plus host-side HTTPS secret substitution | provider receives secret material; only supported HTTPS traffic is substituted |
| BoxRun | BoxLite REST control plane, but the OpenMA adapter does not expose its current network/secret create shape | must fail closed until the deployed BoxRun API proves those capabilities |
| Node/Docker | isolated Docker network with a dual-homed egress sidecar or host netns policy | ordinary proxy environment variables are advisory and bypassable |
| Local subprocess | no isolation boundary | local trusted-debug only; never claim enforced Vault egress |

## Managed guest sudo policy clarification (2026-11-13)

The [managed guest privilege policy](../managed-guest-privileges.md) permits
explicit guest sudo. Guest UID separation cannot satisfy the secret-hiding
requirement above for credentials resident in that guest. Root-only files,
management process environments and in-guest proxies remain inspectable by
guest root. Required enforcement must be outside the guest; no host credentials,
network authorization or privileged-container settings are broadened here.

## Decision

### Preserve the official protocol exactly

OpenMA will not add Vault, proxy, provider, fence, or network fields to
`BetaSelfHostedWork`, `Environment.config`, webhook events, or any other Claude
Managed Agents shape. An unmodified official/community worker remains usable.

Credential egress is a private Runtime Host resource transaction. It begins
only after the official work claim (or an OpenMA-native execution claim) has
been acquired.

### Add a narrow `CredentialEgressPort`

The Runtime Host composes a fifth independent Port:

```ts
interface CredentialEgressPort {
  capabilities(scope): Promise<CredentialEgressCapabilities>;
  prepare({ scope, fence, requirement, idempotencyKey, signal })
    : Promise<CredentialEgressBinding | null>;
  attach({ scope, fence, binding, sandbox, signal }): Promise<void>;
  revoke({ scope, fence, binding, reason }): Promise<void>;
  release({ scope, fence, binding }): Promise<void>;
}
```

`CredentialEgressBinding` is transient and contains only an opaque binding ID
and declared enforcement metadata. It is never written into sandbox lease
metadata, workspace checkpoints, output manifests, logs, or the Managed Agents
wire protocol. Provider adapters and the Port may share a private in-process
registry keyed by that ID for creation-time configuration. Plaintext Vault
credentials are never members of the portable contract.

A runtime profile declares one of:

- `required`: the harness must not start unless the provider proves a
  deny-by-default, non-bypassable route for supported traffic;
- `best_effort`: allow an advisory proxy for trusted local debugging, but label
  it accurately;
- `disabled`: do not prepare a Vault egress binding.

Absence of the Port is equivalent to unsupported, never silently supported.
The default for profiles that predate this ADR is `disabled`, preserving
official worker compatibility. OpenMA-created profiles with attached Vaults
must explicitly request `required`.

### Fence every egress grant

An egress grant is scoped to the complete runtime identity:

```text
(workspaceId, environmentId, sessionId, workId, fence generation)
```

It authorizes only the current Session's active `vault_ids` and only the hosts
declared by those credentials. A central proxy validates the active generation
on every request (or against a bounded cache whose TTL is shorter than the
resource lease). Provider-native secret substitution receives a per-runtime
snapshot and must be revoked or the runtime must be destroyed on lease loss;
it cannot claim live-rotation semantics unless the provider supports an atomic
update.

The sandbox may hold a short-lived egress capability or harmless provider
placeholder. That value is not an upstream credential. Copying it to another
Session, runtime, host, or generation must fail.

### Lifecycle order

The normative transaction is:

```text
claim work / acquire runtime fence
  -> materialize workspace and outputs
  -> prepare egress binding
  -> acquire or restore sandbox using the opaque binding
  -> attach/verify provider wire point
  -> start harness
  -> revoke egress on completion, failure, cancellation, or fence loss
  -> stop/suspend sandbox
  -> release egress binding and other resources
```

`prepare` must happen before sandbox acquisition because E2B, Daytona,
BoxLite, BoxRun, and Docker may require creation-time network policy. `attach`
must finish before the first harness instruction. On lease loss, authorization
is rejected by generation validation before best-effort process termination;
this is the credential-side split-brain fence.

If egress revocation fails, cleanup records an orphan and the old generation
remains rejected by the authoritative fence. Revocation success is not used as
proof of ownership.

### Separate data-plane classes

Vault egress does not absorb all sandbox networking:

- **Vault destinations**: proxy/substitution injects credentials and strips any
  sandbox-supplied competing credential header.
- **Model gateway and Managed Agents control plane**: separate Layer-A routes;
  they are allowlisted but do not resolve Session Vault entries.
- **Public build/package destinations**: deployment policy may allow them
  without credential injection.
- **All other destinations and non-intercepted protocols**: denied when the
  profile requires enforced egress.

This distinction prevents a Session Vault entry from becoming a general
Internet tunnel and avoids treating the model endpoint credential as an MCP or
tool credential.

For an official self-hosted Work, the existing `sessions_token` is also the
HTTP MCP gateway capability. The sandbox sends it only to the exact configured
OpenMA origin and only in `Authorization`. The API decrypts its workspace,
environment, Session, Work, issue/expiry and claim fields, verifies exact token
equality against the current stored claim and heartbeat TTL, then resolves the
Session/server/Vault binding. Reclaim rotates the token. The Cloudflare
provider binds the control-plane origin to a dedicated per-host handler because
the catch-all Vault handler deliberately strips sandbox `Authorization`.

This capability is readable by the in-sandbox worker and therefore may be
stolen from a compromised active sandbox. Its safety comes from narrow API
scope and immediate claim fencing, not secrecy. It never authorizes Vault reads
or becomes the upstream MCP header; the gateway replaces it. Deployments still
need rate limits and should keep heartbeat TTLs short.

### Managed sandbox token (#561)

An OpenMA-managed execution attempt hands its sandbox exactly one opaque
token, shared by the model gateway, MCP gateway, sandbox API, sandbox storage
File API (`/v1/oma/storage`), and Vault egress:
`oma_sbx_` + 43 base62 random characters + 6 base62 CRC32 characters. The
token carries no Session data. A token with a bad shape or checksum is rejected
without a database read. The Session id travels on its own channel: in the path
for the model, MCP, and storage gateways, and as the Basic user name
(`Basic base64(<sessionId>:<token>)`) for the sandbox API and egress.

Only the SHA-256 of the random part is stored, as `{h, s}` entries in
`managed_session_executions.sandbox_token_hashes` on the attempt row. Every
request reads that row directly (no cache, no Session snapshot), and a single
read checks Session, attempt, hash, lease and scope together. Claim, requeue,
settle and interrupt-finalize clear the column, so the fence is unchanged:
losing the attempt revokes every token issued for it. Each attempt receives
a new token. Repeated delivery to the same physical sandbox reuses it. A new
physical incarnation in the same attempt (or a lost in-memory holder after host
restart) rotates it: a compare-and-set atomically replaces the entire column
with one hash, so the old token immediately stops authorizing new requests.
No plaintext token is persisted for recovery.

`s` is the scope, chosen at issue from where the harness runs: `all` for a
harness inside the sandbox (`acp-sandbox`), `egress` for a harness outside
it. The model gateway, MCP gateway and sandbox API admit only `all`; egress
and the sandbox storage File API (`/v1/oma/storage`) admit `all` or `egress`.
An entry whose scope is missing or unknown is rejected, with no permissive
default. A re-issue keeps the attempt's scope.

#### Storage mounts share the single sandbox token (#572, #618)

E2B v2 storage mounts no longer mint or inject R2/S3 temporary credentials
(`createR2TemporaryCredentials`, `:s3:`, and `RCLONE_S3_*` are retired). When a
deployment enables gateway-backed mounts (`OMA_STORAGE_GATEWAY_ENDPOINT`),
`rclone-oma` authenticates against `/v1/oma/storage` using only this same
per-attempt `oma_sbx_` token. The control plane enforces Session membership,
active attempt lease (`401` once settled, cancelled, or rotated), and
`read_only` access (`403`) server-side on every request. When the gateway mount
is not configured, the control plane syncs Memory Stores and outputs from
outside the sandbox with zero storage credentials inside the guest. A sandbox
therefore holds at most one OpenMA credential (`oma_sbx_`).

A store error is `503` (retryable); only a definite rejection is `401`. The
egress forwarder holds the token in memory only and exits only on `401`.
The bundled forwarder listens on the fixed loopback address `127.0.0.1:18080`
(`SANDBOX_RELAY_PORT` in `sandbox-egress/src/relay-port.ts`). All proxy
environment variables use that address, so background processes reconnect
after a relay restart and use the current attempt binding. An occupied port
fails installation with the port number; it never selects a random alternative.
Local-subprocess sandboxes share the host network. At acquisition each
allocates a loopback port and persists it in its sandbox state
(`.oma-relay-port`). Relay restarts reuse that port. Occupancy is an error,
not a reason to allocate another port. This per-sandbox exception was selected
by the coordinating agent; it is not a user-selected global-port change.

No compatibility path: the pre-#561 HMAC relay passes and sealed
`sk-ant-req-v1.` execution `sessions_token`s are neither issued nor
accepted. A sealed `sk-ant-req-v1.` bearer is accepted only as the official
self-hosted Work `sessions_token` above, checked against the current Work
claim.

#### Per-attempt gateway-held egress CA and leaf signing (#590)

The in-sandbox loopback relay (`packages/sandbox-egress`) must never generate,
hold, or persist an egress MITM CA private key (`ca.key` never exists in the
sandbox). Under guest root / explicit `sudo`, an in-sandbox CA private key
would let compromised code mint arbitrary TLS certificates trusted by every
process inside the sandbox (including across attempts on a reused warm
sandbox).

Instead, OpenMA keeps the egress CA private key exclusively on the control
plane:

- **Per-attempt ECDSA P-256 CA (`pathlen:0`)**: generated on the gateway at
  first sandbox-token issuance for an attempt (pure WebCrypto ASN.1/DER, zero
  extra crypto dependency), encrypted at rest with the dedicated cipher
  purpose `"managed.egress.ca"` (Node `secrets.cipherFor("managed.egress.ca")`,
  compatible with pluggable KMS; Cloudflare
  `new WebCryptoAesGcm(env.PLATFORM_ROOT_SECRET, "managed.egress.ca")`), and
  stored in `sealed_egress_ca` alongside `sandbox_token_hashes` on
  `managed_session_executions`, `managed_environment_work`, and
  `managed_tool_requests` across D1, PostgreSQL, MySQL, and SQLite.
- **Atomic lifecycle fencing**: every SQL `UPDATE` that clears
  `sandbox_token_hashes` on claim, requeue, settle, interrupt, cancel, or stop
  clears `sealed_egress_ca = NULL` in the exact same statement. Rotating the
  sandbox token within the same attempt (physical sandbox replacement) preserves
  the attempt's CA; a new attempt mints a fresh CA so leaves from attempt A
  fail TLS verification against attempt B's CA.
- **Public CA delivery only**: `binding.json` carries only the public CA
  certificate (`egressCaCert`), never a private key. The relay atomically
  updates `.oma-egress/ca.crt` and `.oma-egress/ca-bundle.crt` in place before
  publishing `ready.json`. As defense-in-depth, `.oma-egress/` is excluded from
  workspace sync, backups, checkpoints, and snapshots.
- **Gateway leaf signing (`POST /v1/oma/egress/sign`)**: mounted alongside
  `resolve` and `forward` with identical `Basic base64(sessionId:token)` auth
  (`all` or `egress` scope), per-attempt/per-session rate limiting (`429`),
  strict DNS hostname validation (rejecting wildcards, IP literals, ports,
  schemes, and injection characters with `400`), and live Vault resolution:
  only hosts where `resolve` returns `inject === true` are signed (`inject ===
  false` is rejected with `403`). The gateway itself builds the X.509 v3 leaf
  (exactly one DNS SAN matching `hostname`, critical `BasicConstraints:
  CA=false`, critical `KeyUsage: digitalSignature`, `ExtendedKeyUsage:
  serverAuth`, and short validity bounded by the execution lease) and signs it
  with the attempt's CA.
- **Relay behavior and §8.4b resolution**: for `inject === true` hosts, the
  relay generates an ephemeral P-256 leaf keypair in memory, calls
  `POST /v1/oma/egress/sign`, caches the signed leaf per `(hostname, ca)`, and
  fails closed with `502` on signing error — never falling back to direct
  passthrough or local CA generation. For `inject === false` HTTPS hosts, the
  relay tunnels the TLS stream directly without MITM. This resolves the §8.4b
  conflict: `/v1/oma/egress/sign` cannot be abused as an unrestricted signing
  oracle for arbitrary non-credential domains, while real Vault secrets still
  never enter the sandbox (cross-credential placeholder misuse on intercepted
  hosts and plaintext HTTP placeholders remain refused with `403`).
- **Long-lived process truststore caveat**: updating `ca.crt` and
  `ca-bundle.crt` atomically in place covers newly spawned clients (`curl`,
  `gh`, Node, Python, Go) across attempts on a reused warm sandbox, but
  long-lived processes that cache system or custom truststores once at startup
  (such as JVMs reading `cacerts` / `javax.net.ssl.trustStore` or resident
  daemons reading `SSL_CERT_FILE` / `NODE_EXTRA_CA_CERTS` only on boot) will
  not pick up a rotated attempt CA until restarted or explicitly reloaded.

## Provider mapping

Adapters report one of three enforcement levels:

| Level | Meaning | Valid for `required` |
|---|---|---|
| `enforced` | provider/host prevents direct bypass for the declared traffic class | yes |
| `advisory` | proxy variables or cooperative client configuration only | no |
| `unsupported` | no tested wire point | no |

Initial mappings:

- **Cloudflare**: `enforced` after the global outbound handler is installed,
  Internet is deny-by-default, and fence-aware Session lookup is verified.
- **Node/Docker**: `enforced` only with a managed isolated network and egress
  gateway. A user-supplied normal Docker network is not sufficient.
- **E2B**: `enforced` only in hosted/BYOC configurations using host-enforced
  network policy plus either provider transforms or a configured egress
  gateway. Open-source deployments without that feature are `advisory` or
  `unsupported`.
- **Daytona**: `enforced` with a strict domain allowlist and provider Secrets,
  or with an allowlist that makes an OpenMA gateway the only reachable egress.
- **BoxLite**: `enforced` with `network.allowNet` and provider-side `secrets`.
- **BoxRun**: `unsupported` until the runtime API capability handshake confirms
  equivalent fields and OpenMA passes conformance tests.
- **Local subprocess**: always `advisory` and local-debug only.

Provider-native substitution is a trust choice: the provider control plane may
receive plaintext during configuration even though the sandbox does not. A
deployment that requires OpenMA-only custody must select a forced central
gateway mode instead.

## Failure semantics

- Missing CA, gateway, provider rule, Session, Vault binding, or active fence
  is a hard startup failure for `required`.
- A Vault lookup failure for an approved credential-bearing destination is
  denied, never passed through without authentication.
- No matching credential does not automatically mean unrestricted Internet;
  the separate public-egress allowlist decides whether anonymous access is
  allowed.
- A credential host collision across tenants is impossible because lookup is
  first constrained by workspace/tenant and Session `vault_ids`.
- Reclaim rotates generation. The old runtime's next request is rejected even
  if it has not yet observed heartbeat failure.
- Logs contain binding IDs, scope hashes, host, decision, status, generation,
  and latency. They never contain proxy capability values, upstream headers,
  request bodies, or credentials.

## Verification

Every provider claiming `enforced` must pass the same conformance and chaos
matrix:

1. approved host receives the correct Session credential;
2. same hostname in another tenant/Session never receives it;
3. unbound Vault and arbitrary host are denied according to policy;
4. client ignores proxy variables and direct connect still fails;
5. stale generation is rejected before sandbox termination completes;
6. proxy/control-plane outage fails closed;
7. credential rotation behavior matches the declared live/snapshot capability;
8. bindings, checkpoints, process identity, and logs contain no credential or
   egress-capability value;
9. IPv4, IPv6, DNS, UDP, QUIC, alternate ports, redirects, and CONNECT are
   either covered or explicitly denied;
10. restored/retained runtimes cannot reuse a prior generation's grant.

Docker provides the deterministic local conformance lane. Credentialed cloud
lanes are opt-in release gates because hosted provider enforcement cannot be
faithfully emulated by a lightweight fake.

## Consequences

OpenMA gains a uniform policy and lifecycle contract without pretending that
all provider network implementations are equivalent. The official Managed
Agents ecosystem stays reusable because its public shapes and worker process
remain unchanged.

The cost is an additional deployment component for providers without native
substitution, stricter startup failures, and provider-specific adapters below
the Port. That complexity is intentional: a bypassable environment-variable
proxy is useful for debugging but cannot be represented as a Vault security
boundary.

---

## Product API alignment: plain `env` vs Vault `environment_variable` (#518)

OpenMA aligns its user-facing environment-variable and secret surfaces with the
**OpenAI Agents API** reference split while keeping **Claude Managed Agents**
(`BetaCloudConfigParams`) wire-compatible:

| Mechanism | Reference shape | What lands in sandbox | Where real value lives |
|---|---|---|---|
| **Environment plain `env`** | OpenAI `environment.env` (`type: "openai_hosted"`); CMA OpenMA extension `Environment._oma.env` | **Real string values** exported directly into the sandbox process environment (readable by agent code and shell commands) | Environment JSON document (`managed_environments.document` across D1, SQLite, PostgreSQL, MySQL) |
| **Vault `environment_variable` credential** | OpenAI & CMA Vault `auth.type: "environment_variable"` (`secret_name`, `secret_value`, `networking`, `injection_location`) | **Opaque `oma_vault_*` placeholder only** (HMAC-SHA256 bound to `(workspaceId, sessionId, credentialId)`) | Encrypted Vault store; substituted **only** at outbound egress on `networking.allowed_hosts`, with response headers scrubbed |

### Validation, reserved names, and conflict rejection

Shared zero-dependency rules live in
`packages/managed-agents-domain/src/env-vars.ts`:

- **Syntax**: POSIX-portable `^[A-Za-z_][A-Za-z0-9_]*$`.
- **Reserved names** rejected on plain `env` (`_oma.env`, `_oma.runtime.env`,
  OpenAI `environment.env`, Runtime Host `plainEnv`) **and** Vault
  `environment_variable` `secret_name`:
  `PATH`, `CODEX_*`, `OPENAI_API_KEY`, `OMA_*`, `HTTP_PROXY`, `HTTPS_PROXY`,
  `ALL_PROXY`, `NO_PROXY`, `http_proxy`, `https_proxy`, `all_proxy`,
  `no_proxy`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`,
  `CURL_CA_BUNDLE`.
- **Plain `env` vs Vault collision**: Session create and `vault_ids` update
  return `400 invalid_request_error` if any Environment plain `env` key
  collides with an attached Vault `environment_variable` `secret_name` or
  `cap_cli` bootstrap env name (for both CMA and OpenAI sessions).
- **Fail-closed admission (`SandboxCredentialAdmission`)**: both Node
  (`packages/control-plane-node`) and Cloudflare (`apps/main`) reject cloud
  Session create / `vault_ids` update with `400 invalid_request_error` when an
  attached Vault carries `environment_variable` or `cap_cli` credentials and
  egress substitution is unavailable (for example missing `PLATFORM_ROOT_SECRET`
  or non-HTTPS `PUBLIC_BASE_URL` on Node / Cloudflare E2B). Secrets never fall
  back to plaintext inside the sandbox.

### CMA SDK & Runtime Host extension point

Anthropic's public CMA `Environment.config` (`BetaCloudConfigParams`) carries
only `type`, `networking`, and `packages` and stays **100% untouched**:

1. **API / `@openma/sdk`**: OpenMA accepts optional plain `env` under the
   namespaced `_oma` field (`POST /v1/environments`, `POST /v1/environments/:id`
   with `null` to clear) and exposes typed `_oma.env` on
   `OpenMA.beta.environments`.
2. **Runtime Host (`@open-managed-agents/managed-runtime-host`)**: self-hosted
   workers and provider hosts can compose `RuntimeEnvironmentExtensionPort`
   (constructed via `createRuntimeEnvironmentExtension`) alongside
   `CredentialEgressPort` on `createManagedRuntimeHost`,
   `createManagedRuntimeProviderHost`, or `createManagedEnvironmentWorker` (or
   set `ManagedRuntimeProfile.plainEnv`). Before compute is allocated,
   `resolveRuntimeEnvironmentProfile`:
   - validates `plainEnv` against reserved names;
   - rejects collisions with `vaultEnvNames`;
   - auto-escalates `credentialEgress.requirement` to `"required"` whenever
     `vaultEnvNames` is non-empty (failing closed if no `enforced`
     `CredentialEgressPort` is wired);
   - merges `plainEnv` beneath driver-owned `ANTHROPIC_*` worker env vars so
     official CMA worker credentials remain authoritative.

### Provider fail-closed matrix

| Provider / Runtime | Plain `_oma.env` / `environment.env` | Vault `environment_variable` egress | Behavior when enforced egress is unavailable |
|---|---|---|---|
| Cloudflare Sandbox (`OmaOutbound`) | Real values via `setEnvVars` | `enforced` live substitution (`MAIN_MCP.credentialEgress`, `enableInternet = false`) | Fails closed with `400` if `PLATFORM_ROOT_SECRET` is missing |
| Cloudflare E2B (`SANDBOX_ADAPTER=e2b`) | Real values via `setEnvVars` | Loopback forwarder relay (`advisory` unless wrapped in enforced `CredentialEgressPort`) to HTTPS `/v1/oma/egress` | Fails closed with `400` at Session create if `PUBLIC_BASE_URL` is missing/non-HTTPS; `ManagedRuntimeHost` fails closed for `required` without an `enforced` port |
| Node self-hosted (Docker / E2B / Daytona / LiteBox / BoxRun / OpenSandbox / Sprites) | Real values via `applyEnvironmentPlainEnv` | Loopback forwarder relay to HTTPS `/v1/oma/egress` (`advisory` unless provider injects an `enforced` `CredentialEgressPort`) | Fails closed with `400` at Session create when `PLATFORM_ROOT_SECRET` or HTTPS `PUBLIC_BASE_URL` is absent; `ManagedRuntimeHost` fails closed for `required` unless driver reports `enforced` |
| Local subprocess | Real values (trusted local debug) | `advisory` loopback relay only; never claims `enforced` | Rejected by `ManagedRuntimeHost` when `credentialEgress.requirement === "required"` |
