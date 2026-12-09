# `@open-managed-agents/sandbox-adapter-mabox`

OpenMA `FullHarnessSandboxPort` (`SandboxPort`, `SandboxRuntimePort`, `SandboxDuplexProcessPort`, `SandboxManagedProcessPort`), `SandboxProviderPort`, `SandboxFactory`, and Sandbox SDK v2 (`@open-managed-agents/sandbox-adapter-mabox/v2`) adapter for [`mabox`](https://github.com/mabox-ai/mabox) microVM sandboxes.

Speaks mabox's HTTP control plane (`mabox dev` locally or `mabox-control-server` in production) directly over `fetch` with zero external SDK dependencies.

## Quick Local Setup (macOS Apple Silicon / Linux)

1. Start a local mabox dev server (defaults to `http://127.0.0.1:8080`, Apple `Virtualization.framework` on macOS or Firecracker/namespaces on Linux):

```bash
mabox init   # one-time native kernel/rootfs bootstrap
mabox dev    # listens on http://127.0.0.1:8080
```

2. Point OpenMA at mabox:

```bash
SANDBOX_PROVIDER=mabox
MABOX_ENDPOINT=http://127.0.0.1:8080
```

## Configuration Environment Variables

| Variable | Default | Description |
|---|---|---|
| `MABOX_ENDPOINT` | `http://127.0.0.1:8080` | Control-plane base URL (`http://` or `https://`). |
| `MABOX_EDGE_ENDPOINT` | unset | Optional `mabox-edge-proxy` base URL (`http(s)://` or `ws(s)://`) for cloud Binary WebSocket duplex stdio (`/_mabox/agent/{sandbox}/stdio`). When unset, `spawnDuplexProcess` connects directly to the local Virtio-VSOCK 1024 Unix socket. |
| `MABOX_STATE_DIR` | `~/.mabox/state` | Local `mabox dev` state directory used to locate AppleVZ (`vz/sandboxes/<id>/vm-config.json`) or Firecracker (`sandboxes/<id>/vsock.sock`) Virtio-VSOCK sockets for `spawnDuplexProcess`. |
| `MABOX_VSOCK_SOCKET` | auto-discovered | Explicit Unix socket path overriding `MABOX_STATE_DIR` discovery for local `spawnDuplexProcess`. |
| `MABOX_CONTROL_API_TOKEN` / `MABOX_API_KEY` | unset | Optional Bearer token for authenticated servers. Never injected into the sandbox. |
| `MABOX_TENANT` | `default` | Tenant identifier for control-plane operations. |
| `MABOX_IMAGE_REF` | `SANDBOX_IMAGE` or `/rootfs.ext4` | Rootfs path or image reference. Environment-selected catalog images override this. |
| `MABOX_VCPU_COUNT` | `1` | Guest vCPU count. |
| `MABOX_MEMORY_MIB` | `512` | Guest memory in MiB. |
| `MABOX_DISK_SIZE_MIB` | unset | Optional guest disk size limit in MiB. |
| `MABOX_PROFILE` | unset | Optional mabox runtime profile name. |
| `MABOX_TEMPLATE` | unset | Optional mabox template reference. |
| `MABOX_POOL` | unset | Optional scheduling pool (sets `node_id: "auto"` when `MABOX_NODE_ID` is unset). |
| `MABOX_NODE_ID` | auto-selected | Explicit worker node ID. |
| `MABOX_LEASE_TTL_MS` | `1800000` | Initial sandbox lease TTL in ms. |
| `MABOX_HARD_TTL_MS` | unset | Optional hard lifetime cap in ms. |
| `MABOX_RENEWAL_WINDOW_MS` | `30000` | Lease renewal window in ms. |
| `MABOX_READY_TIMEOUT_MS` | `60000` | Timeout waiting for sandbox boot/pause/resume/destroy. |
| `MABOX_DEFAULT_TIMEOUT_MS` | `120000` | Default `exec` command timeout in ms. |
| `MABOX_EGRESS_RELAY_PORT` | `18080` | Loopback port for OMA's local egress relay (`mabox-guest-agent` listens on `127.0.0.1:8118`, so `18080` does not collide). |
| `MABOX_UPSTREAM_PROXY` | auto-detected | Optional HTTP CONNECT proxy URL for OMA's in-sandbox egress relay (auto-detected from guest `HTTPS_PROXY`, e.g. `http://127.0.0.1:8118` in air-gapped microVMs; set `none` to disable). |
| `MABOX_SUSPEND_KIND` | `memory` | Advertised suspend/checkpoint capability (`memory` or `filesystem`). |
| `MABOX_NETWORK_EGRESS` | unset | Optional `allow` or `deny`. |
| `MABOX_NETWORK_MODE` | unset | Optional `airgapped` or `tap`. |
| `MABOX_ALLOWED_HOSTS` | unset | Optional comma-separated egress allowlist. |
| `MABOX_BLOCKED_HOSTS` | unset | Optional comma-separated egress blocklist. |
| `MABOX_ALLOW_PRIVATE_IPS` | unset | Optional `true`/`false` to permit private/loopback IPs through `mabox-proxy`. |

## Testing

Unit tests (mock HTTP server):

```bash
pnpm --filter @open-managed-agents/sandbox-adapter-mabox test
pnpm --filter @open-managed-agents/sandbox-adapter-mabox typecheck
```

Live test against a running `mabox dev`:

```bash
MABOX_LIVE_TEST=1 MABOX_ENDPOINT=http://127.0.0.1:8080 \
  pnpm --filter @open-managed-agents/sandbox-adapter-mabox test:live
```
