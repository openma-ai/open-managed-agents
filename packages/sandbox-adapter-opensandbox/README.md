# OpenSandbox adapter

Implementation of OpenMA's Sandbox SDK v2 adapter (`./v2` `SandboxAdapterPort`),
`FullHarnessSandboxPort` (`SandboxPort & SandboxRuntimePort & SandboxDuplexProcessPort & SandboxManagedProcessPort`),
and compatibility v1 `SandboxProviderPort` / `SandboxFactory`, backed by the official
[`@alibaba-group/opensandbox`](https://github.com/opensandbox-group/OpenSandbox/tree/main/sdks/sandbox/javascript)
TypeScript SDK. The SDK owns lifecycle requests, readiness, command streams,
file transfer, lease renewal, network policy, Credential Vault, and endpoint discovery.
The package is private.

The SDK and `undici` are optional peer dependencies, matching the other provider
adapters. Source installs include `@alibaba-group/opensandbox@1.2.1` and
`undici@8.12.4` as development dependencies for tests; production-only packaging
must install the selected provider's peer SDK:

```sh
npm install @alibaba-group/opensandbox@^1.2.1 undici@^8.12.4
```

SDK creation telemetry is disabled. API keys remain in the SDK's control-plane
connection configuration and are never forwarded as sandbox environment variables.

## Quick start (Node control plane)

Start a Docker-backed server as in the upstream
[Harbor example](https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/examples/harbor-evaluation.md):

```sh
uv pip install opensandbox-server
opensandbox-server init-config ~/.sandbox.toml --example docker
opensandbox-server
```

Configure the OpenMA Node server (which composes the native Sandbox SDK v2 adapter
directly via `sessionSandboxAdapter`):

```sh
SANDBOX_PROVIDER=opensandbox
OPENSANDBOX_RUNTIME=docker
OPENSANDBOX_DOMAIN=localhost:8080
OPENSANDBOX_API_KEY=your-server-key
OPENSANDBOX_DEPLOYMENT_ID=prod-us-east
SANDBOX_IMAGE=node:22-slim
```

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPENSANDBOX_RUNTIME` | required in Node v2 composition | Declared server backend: `docker`, `kubernetes`, or `fast`. Keeps backend semantics explicit; unsupported combinations fail closed rather than silently downgrading. |
| `OPENSANDBOX_DOMAIN` | `localhost:8080` | Server `host[:port]` without scheme, credentials, path, query, or fragment. |
| `OPENSANDBOX_API_KEY` | unset | Lifecycle API key; optional for a no-auth development server. `OPEN_SANDBOX_API_KEY` is the official SDK-compatible fallback name. |
| `OPENSANDBOX_PROTOCOL` | `http` | `http` or `https` for domain and scheme-less service endpoints. |
| `OPENSANDBOX_DEPLOYMENT_ID` | `default` | Stable deployment identifier hashed into `oma-deployment` metadata and checked on serialized handles, refs, `list`, `attach`, `resume`, `release`, and `discard`. Set distinct values when multiple OpenMA deployments share one OpenSandbox server. |
| `OPENSANDBOX_TIMEOUT_SECONDS` | `1800` | Initial sandbox lifetime, integer seconds, minimum `60`. In Node v2 composition, the resulting lease must cover `SANDBOX_IDLE_PAUSE_MS + 15 min` (`SANDBOX_LEASE_MARGIN_MS`). OpenMA renews active execution leases via `keepAlive` only during executions. |
| `OPENSANDBOX_MAX_LIFETIME_MS` | unset (`null`) | Optional continuous-run lifetime cap in milliseconds, if the operator's server enforces one. |
| `OPENSANDBOX_TEMPLATE_ID` | unset | Required for new `fast` sandboxes: ID of a `Succeeded` OpenSandbox template. Uses `Sandbox.createFromTemplate`; refused on `docker` / `kubernetes`. |
| `OPENSANDBOX_SUSPEND_KIND` | `memory` for `docker`/`fast`, else `filesystem` | Advertised v1 suspend kind. `memory` is refused on `kubernetes` or when `OPENSANDBOX_RUNTIME` is unset. |
| `OPENSANDBOX_VOLUMES` | unset | JSON array of official SDK `Volume` objects (`host` / `pvc` / `ossfs`, exactly one each) passed to `Sandbox.create`. Values are never logged or echoed in errors. Refused on `fast`. |
| `OPENSANDBOX_EGRESS_MODE` | `gateway` | Credential substitution mode: `gateway` (default, OpenMA gateway forwarder) or `native` (opt-in OpenSandbox Credential Vault via `native.egress`). In `main-node` today, `OPENSANDBOX_EGRESS_MODE=native` fails closed with `SandboxAssemblyError` because `NodeSessionSandbox` does not yet wire `SandboxEgressDepsPort.secrets` / host-scoped substitutions; compose `createOpenSandboxV2Adapter({ egressMode: "native" })` directly with `createSandboxPorts` when supplying `secrets`. |
| `OPENSANDBOX_NETWORK_ENFORCEMENT` | `true` | Applies compiled `NetworkPolicy` rules at sandbox creation and runtime updates. Set `false` only on deployments without an OpenSandbox egress sidecar (cannot be `false` with `egressMode: "native"`). |
| `OPENSANDBOX_ENVIRONMENT_SNAPSHOTS` | `true` on `docker`/`kubernetes`, omitted on `fast` | Enables workspace-scoped `snapshotEnvironment` / `deleteEnvironmentSnapshot`. Always refused on `fast` because Fast snapshots retain VM memory/processes. |
| `OPENSANDBOX_EGRESS_RELAY_PORT` | `18081` when OpenSandbox egress sidecar is active, else `18080` | Loopback port for OpenMA's in-sandbox forwarder relay (avoids colliding with OpenSandbox's own sidecar port `18080` in shared netns). |
| `OPENSANDBOX_SNAPSHOT_TIMEOUT_MS` / `OPENSANDBOX_SNAPSHOT_POLL_MS` | `600000` / `1000` | Wait budget and poll interval for a snapshot to reach `Ready`. |
| `OPENSANDBOX_READY_TIMEOUT_MS` | `120000` | Provisioning, pause completion, and execd readiness deadline in milliseconds. |
| `OPENSANDBOX_CPU` / `OPENSANDBOX_MEMORY` | `1` / `1Gi` | Container `resourceLimits` for `docker` / `kubernetes`. Ignored on `fast` template creation and passed as `{}` on `fast` snapshot restore so the pool profile is preserved. |
| `SANDBOX_IMAGE` | `node:22-slim` | Default container image for `docker` / `kubernetes`. Must provide Node.js, `sh`, `tail`, `/usr/bin/env`, and any selected harness executables. |

## Sandbox SDK v2 Adapter (`./v2`)

Import `createOpenSandboxV2Adapter` from `@open-managed-agents/sandbox-adapter-opensandbox/v2`
and compose it with `createSandboxPorts` from `@open-managed-agents/sandbox-port-kit`:

```ts
import { optionsFromEnvironment } from "@open-managed-agents/sandbox-adapter-opensandbox";
import { createOpenSandboxV2Adapter } from "@open-managed-agents/sandbox-adapter-opensandbox/v2";
import { createSandboxPorts } from "@open-managed-agents/sandbox-port-kit";

const adapter = createOpenSandboxV2Adapter({
  connection: optionsFromEnvironment(env),
  backend: "docker", // explicit: "docker" | "kubernetes" | "fast"
  deploymentId: "prod-us-east",
  leaseMs: 1_800_000,
  egressMode: "gateway", // default; or "native" for OpenSandbox Credential Vault
});

const { ports } = createSandboxPorts(adapter, deps);
```

### Ownership, Deployment, and Backend Isolation

Every sandbox created or restored by the v2 adapter carries Kubernetes-label-safe
metadata (`oma-managed=true`, `oma-deployment=d-<sha256>`, `oma-backend=<backend>`,
losslessly encoded `oma-workspace-id` and `oma-session-id`):

- **Handles & ResumeRefs**: `attach`, `keepAlive`, `checkpoint`, `pause`, `resume`,
  `release`, `discard`, `snapshotEnvironment`, and `deleteEnvironmentSnapshot` validate
  exact `provider`, `deploymentId`, `backend`, and `workspaceId`/`sessionId` ownership
  before issuing provider mutations.
- **Server-side verification**: `attach` and `release` fetch live `SandboxInfo` and
  re-verify remote `metadata` before connecting, resuming, or killing, so forged or
  recycled IDs cannot cross deployments, backends, or workspaces.
- **Orphan listing & cleanup**: `list` paginates `SandboxManager.listSandboxInfos`,
  skips `Deleted`/`Deleting` entries, and re-verifies ownership labels client-side.
  `release` and `discard` are idempotent on HTTP `404`.
- **Workspace-scoped environment snapshots**: on `docker` and `kubernetes`,
  `snapshotEnvironment` embeds the deployment hash, backend, workspace ID, and snapshot
  ID into the opaque `EnvironmentSnapshotRef`. `acquire` refuses cross-workspace,
  cross-deployment, and cross-backend environment snapshots fail-closed.

### Persistence Guarantees & Backend Matrix

OpenSandbox pause does **not** freeze `expires_at`: expiry stays absolute while a
sandbox is paused, and the server expires the runtime at that deadline. Pause is
for hot reclaim inside the TTL window; durable recovery relies on `Ready` snapshots
taken before pause and published under the execution fence (with fenced Memory and
output write-back owned by the shared Session sandbox core).

- **Ready snapshot before pause**: `checkpoint` polls until `status.state === "Ready"`
  (cleaning up the snapshot if aborted while polling) before returning `kind: "snapshot"`.
  In the shared Session sandbox core, idle pause runs `storage.sync("before_stop")`
  and `checkpoint` before calling `pause`.
- **Same-handle attach vs changed handle on snapshot restore**: `attach` and
  `resume(kind: "self")` wake a paused sandbox in place with the same `runtimeId`.
  Once expired or terminated (`404` / `Terminated` / `Deleted`), `attach` returns
  `"gone"`, and `resume(kind: "snapshot")` verifies the snapshot is `Ready` and creates
  a new sandbox with a **changed handle**.
- **Interrupted ref publication & snapshot GC**: aborting during `acquire` destroys the
  unrecorded sandbox; aborting during `checkpoint` / `snapshotEnvironment` best-effort
  deletes the unrecorded snapshot. Published snapshots superseded by newer snapshots
  are deleted via `discard`, and expired environment cache entries via
  `deleteEnvironmentSnapshot`.

| Backend (`OPENSANDBOX_RUNTIME`) | Creation source | Pause retains | Environment snapshots (`snapshotEnvironment`) | Volumes (`OPENSANDBOX_VOLUMES`) | Verification status |
| --- | --- | --- | --- | --- | --- |
| `docker` | OCI `image` or `snapshotId` | Files, memory, running processes (container freeze) | Supported (workspace-scoped container snapshot) | Supported (`pvc` / `host` / `ossfs`) | v2 adapter & native Vault: unit-tested against SDK HTTP doubles; v1 lifecycle & #566 relay: previously live-certified on Docker; **v2 host composition requires live Docker certification run** |
| `kubernetes` (BatchSandbox) | OCI `image` or `snapshotId` | Files only (rootfs commit; no processes/memory — `suspendKind: "memory"` refused) | Supported (workspace-scoped container snapshot) | Supported (`pvc` / `host`) | Unit-tested against SDK HTTP doubles only; **live Kubernetes BatchSandbox unverified** |
| `fast` | `OPENSANDBOX_TEMPLATE_ID` (`createFromTemplate`) or `snapshotId` (refuses container image overrides) | Files, memory, running processes (rootfs + vmstate) | Omitted (Fast snapshots retain VM memory/processes; use prebuilt templates) | Refused fail-closed | Unit-tested against SDK HTTP doubles; v1 template/pause/snapshot previously live-tested on K8s; **v2 Fast path requires live certification run** |

## Selectable Credential Injection (`gateway` vs `native`)

Deployment composition chooses credential injection via `egressMode`:

1. **`gateway` (default)**: `native.egress` is omitted, so `createSandboxPorts` composes
   OpenMA's `createForwarderEgress` plus `vendor.applyFirewall`.
   - **Custody**: plaintext credentials stay on the OpenMA control plane and never enter
     OpenSandbox. The sandbox receives only opaque placeholders and a short-lived
     attempt-bound token (`oma_sbx_`).
   - **Relay port**: when OpenSandbox's egress sidecar runs on port `18080`,
     `OpenSandbox.egressRelayPort()` selects `18081` (or `OPENSANDBOX_EGRESS_RELAY_PORT`)
     so the forwarder relay does not collide with the sidecar.
   - **Recommended for**: multiple credentials per Session, expiring or refreshable OAuth
     credentials, and standard `main-node` deployments.

2. **`native` (opt-in via `native.egress`)**: uses OpenSandbox's sandbox-scoped
   Credential Vault (`POST`/`PATCH`/`DELETE /credential-vault` + `credentialProxy: { enabled: true }`
   on `docker`/`kubernetes`).
   - **Provider custody**: plaintext inline credentials are sent to the OpenSandbox
     Credential Vault sidecar (or FastPath control-plane relay on Fast) for the duration
     of the execution. The sandbox environment contains only the placeholder, never the
     plaintext secret.
   - **Host-scoped header/body placeholders**: maps each substitution to an HTTPS
     `CredentialBinding` (`auth.type = "passthrough"`) scoped strictly to normalized
     `hosts` and requested `header`/`body` surfaces.
   - **Rotation, replacement & removal**: `egress.update` patches the vault with
     `expectedRevision` (retrying once on HTTP `412`), rotates values or swaps bindings,
     and deletes the vault + clears placeholder env vars when substitutions become empty.
   - **Revocation before snapshot & teardown**: the adapter unconditionally deletes the
     sandbox's Credential Vault (`404` = idempotent) before every `checkpoint`,
     `snapshotEnvironment`, `pause`, and `release` (including after a control-plane
     restart). Live mid-turn `checkpoint` re-provisions the vault from `deps.secrets.read`
     after the snapshot reaches `Ready`; `snapshotEnvironment`, `pause`, and `release`
     revoke permanently.
   - **Credential expiry limit (fail-closed)**: OpenSandbox inline credentials have no
     server-side TTL or refresh, so credentials with `expiresAt !== null` are rejected
     fail-closed before contacting the vault.
   - **Multiple substitutions limit (fail-closed)**: policies with more than one
     substitution are rejected fail-closed in `native` mode; use `gateway` mode for
     multi-credential Sessions.
   - **Execution-lease limits**: `createSandboxPorts` binds the execution attempt token
     via `deps.egress.gateway.issueToken` before calling `attach`/`update`. OpenSandbox
     does not automatically expire inline vault entries when an OpenMA execution lease
     ends; revocation relies on explicit `revoke` / pre-snapshot / pre-pause / `release`
     calls and sandbox TTL expiry.

### Network Enforcement Limits

- Cloud metadata destinations (`169.254.169.254/32`, `fd00:ec2::254/128`,
  `100.100.100.200/32`, `metadata.google.internal`) are emitted as leading `deny`
  rules even under `unrestricted` networking; loopback stays open for in-sandbox
  services.
- Under `limited` networking, `applyOpenSandboxFirewall` deletes removed host rules
  before patching updates so policy narrowing takes effect immediately.
- OpenSandbox's `patchEgressRules` / `deleteEgressRules` preserve the creation-time
  `defaultAction`. Attempts to flip `defaultAction` at runtime (for example narrowing
  `allow` to `deny`) fail closed rather than silently leaving the sandbox open.
- **Verification note**: network rule compilation, narrowing order, and fail-closed
  `defaultAction` guards are unit-tested against SDK HTTP doubles. Direct-IP egress
  blocking and real `dns+nft` packet isolation depend on the operator's OpenSandbox
  server/sidecar deployment and must be verified live in that environment.

## Harness Primitives (`FullHarnessSandboxPort`)

- **Base compute & binary files**: `exec`, `readFile`, `readFileBytes`, `writeFile`,
  `writeFileBytes`, `setEnvVars`, `registerCommandSecrets`, `resolveWorkspaceRoot`
  (ADR 0016 image `WORKDIR`, falling back to `/workspace`), `destroy`.
- **3-pipe duplex stdio (`spawnDuplexProcess`)**: authenticated Node relay over an
  OpenSandbox service endpoint with private `0700`/`0600` spec handoff (secrets and
  relay token never appear in execd argv), bounded output history + offset resume
  across checkpoint/transient disconnects, `undici` `bodyTimeout: 0` for long-silent
  raw stdio without heartbeat bytes, and repeatable `/exit` receipt polling preserving
  #566 exit observation recovery and no-exit/no-capture safeguards.
- **Clean-env managed launch (`startManagedProcess`)**: delegates to
  `startManagedProcessViaDuplex` (`/usr/bin/env -i --`) over the private stdio relay
  so Environment Work workers start with a wiped replacement environment and no
  secret material in execd argv.

## Testing

Run the unit and local relay tests (no OpenSandbox server required):

```sh
pnpm --filter @open-managed-agents/sandbox-adapter-opensandbox test
pnpm --filter @open-managed-agents/sandbox-adapter-opensandbox typecheck
```

Run opt-in live certification against a real OpenSandbox server (creates temporary
sandboxes and snapshots and deletes them in cleanup):

```sh
OPENSANDBOX_DOMAIN=localhost:8080 \
OPENSANDBOX_RUNTIME=docker \
OPENSANDBOX_API_KEY=your-server-key \
pnpm --filter @open-managed-agents/sandbox-adapter-opensandbox test:certification
```

To also run the opt-in native Credential Vault live certification test (synthetic
tokens only, requires an OpenSandbox server with egress/Credential Proxy enabled):

```sh
OMA_OPENSANDBOX_NATIVE_VAULT_CERTIFICATION=1 \
OPENSANDBOX_DOMAIN=localhost:8080 \
OPENSANDBOX_RUNTIME=docker \
pnpm --filter @open-managed-agents/sandbox-adapter-opensandbox test:certification
```
