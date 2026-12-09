# boxd adapter

Sandbox SDK v2 adapter (`./v2`, `createBoxdV2Adapter`) backed by
[boxd](https://boxd.sh?ref=open-managed-agents) machines, through the official
[`@boxd-sh/sdk`](https://www.npmjs.com/package/@boxd-sh/sdk) TypeScript SDK.
The Node server composes it for `SANDBOX_PROVIDER=boxd`.
Each Session sandbox is its own boxd machine: a full Ubuntu 24.04 VM with
Node.js, Python, git and passwordless `sudo`. The package is private.

The SDK is an optional peer dependency, like the other provider adapters.
Source installs include it as a development dependency for tests. A
production install adds it for the deployment that selects this provider:

```sh
pnpm add -w @boxd-sh/sdk
# or, for the Docker image:
SANDBOX_PROVIDERS=@boxd-sh/sdk docker compose build
```

Configure the OpenMA Node server:

```sh
SANDBOX_PROVIDER=boxd
BOXD_API_KEY=your-boxd-api-key
# Session outputs from a remote sandbox need shared object storage:
FILES_S3_ENDPOINT=...
FILES_S3_BUCKET=...
FILES_S3_ACCESS_KEY=...
FILES_S3_SECRET_KEY=...
```

Create the API key with the boxd CLI: `boxd auth keys create <name> --org <org>`.
A key belongs to one organization.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BOXD_API_KEY` | required | boxd API key. It stays in the OpenMA process and is never passed into a machine. |
| `BOXD_ORG` | the key's organization | Organization (name or id) the machines are created in. |
| `BOXD_REGION` | the key's default region | Region for new machines, for example `fra` or `nyc`. |
| `BOXD_SNAPSHOT` | unset | Snapshot to boot new machines from. Unset boots boxd's default Ubuntu image. |
| `BOXD_VCPU` | the organization's default | `1`, `2`, `4` or `8` vCPUs (4, 8, 16 or 32 GiB RAM). Not allowed together with a snapshot, because a machine keeps its snapshot's size. |
| `BOXD_NAME_PREFIX` | `oma-` | Machine name prefix. A random suffix makes every name unique. |
| `BOXD_LABELS` | unset | Extra machine labels, `key=value` pairs separated by commas. |
| `BOXD_READY_TIMEOUT_MS` | `120000` | How long creating a machine may take until the first command runs. |
| `BOXD_EXEC_TIMEOUT_MS` | `120000` | Command timeout when the caller passes none. |

`SANDBOX_IMAGE` is not used: boxd machines boot from boxd's image or from a
snapshot. An Environment that selects a catalog image (`SANDBOX_IMAGES`) names
a boxd snapshot as its `reference`, and that snapshot overrides
`BOXD_SNAPSHOT` for its Sessions. To prepare a base, set up one machine the
way you want it and save it with `boxd snapshots save <machine> <name>`.

## Sandbox SDK v2 lifecycle

| v2 call | boxd |
| --- | --- |
| `acquire` | `machines.create` with `isolated: true`, labels `oma-managed`, `oma-workspace-id`, `oma-session-id` and `oma-machine` (the machine's own name), then `waitUntilReady` and the preparation below. The plan's image is `boxd-default` (boxd's Ubuntu image) or a snapshot name. |
| `attach` | `machines.get`, then `wake` for a machine that hibernated or is in standby, `start` for a stopped one. A machine that is not found, failed or destroyed is `"gone"`. |
| `keepAlive` | `machines.get`: alive while the machine exists and is not stopped. A machine has no lease, so `ttlMs` is ignored. |
| `pause` | `machines.hibernate`: disk, memory and processes are kept. Returns `kind: "self"`; `resume` wakes the same machine. A machine already in standby or hibernated is left as it is. |
| `checkpoint` | boxd snapshots are not mapped: returns `kind: "self"`. A lost machine is replaced by a new one. |
| `release` | `machines.delete` by the handle's id. Not found counts as released. |
| `list` | `machines.list` by the `oma-managed` label and `BOXD_LABELS`, for orphan reaping. Only machines whose `oma-machine` label is their own name and whose name starts with `BOXD_NAME_PREFIX` are listed, so a fork or a restore of a sandbox is never reaped. |
| `snapshotEnvironment` | Not provided, so no environment cache is built. |

There is no native storage or egress port: `createSandboxPorts` composes the
sandbox-port-kit defaults (file sync for Memory Stores and outputs, and the
egress relay). All sandboxes of one adapter share one SDK client.

## Sandbox calls

| OpenMA call | boxd |
| --- | --- |
| `sandboxFactory` | `machines.create` with `isolated: true`, labels `oma-managed`, `oma-session-id` and `oma-allocation-id`, then `waitUntilReady`. One machine per call, never reused. Kept for callers that take a `SandboxFactory`. |
| `exec` | `machines.exec` in `/workspace`, with the Session environment and the per-call timeout. A timed-out command is stopped on the machine. A machine that is gone raises `SandboxGoneError`. |
| `spawnDuplexProcess` | `machines.streamExec`: live stdin, stdout and stderr, byte-exact, with the process's exit code. `kill` ends the call, which stops the process group. |
| `startManagedProcess` | `spawnDuplexProcess` of `/usr/bin/env -i` (`startManagedProcessViaDuplex`): the process gets only its own environment. |
| `suspend` / `resume` | `machines.hibernate` / `wake`. No checkpoints and no lease. |
| `readFile*` / `writeFile*` | `machines.files.download` / `upload`. Binary safe. Relative paths resolve against `/workspace`. Upload creates missing parent directories. |
| `destroy` | `machines.delete` by the id create returned. A machine that is already gone counts as destroyed. |

Before `acquire` or the factory returns, it creates `/workspace`, `/oma`,
`/mnt/session/outputs` and `/mnt/memory` and gives them to the machine's
unprivileged user, and routes `apt-get` and `apt` through `sudo`, so an
Environment's `packages.apt` installs. If the machine is not ready within
`BOXD_READY_TIMEOUT_MS`, the adapter deletes it and throws. If that delete
fails as well, the error names the machine id.

Auto-suspend is off on these machines, so a long, quiet command is not paused
mid-turn. OpenMA's own idle pause hibernates the machine. boxd's idle
hibernation (the organization's timeout) still applies; `attach` and the next
command wake the machine.

Machines are isolated: they never join the organization's private network,
have no metadata endpoint and hold no boxd credential. They do have outbound
internet access, which agents need for package installs. SSH is off. Every
machine also has a public HTTPS URL, `https://<machine-name>.<region>.boxd.sh`,
that forwards to port 8000 inside it: a server an agent starts on port 8000 is
reachable from the internet.

A sandbox's machine is deleted when OpenMA releases the sandbox. The Node
server's orphan reaping lists machines by their labels and deletes those whose
Session ended or now uses another machine. A machine whose Session it does not
know is left alone. Every
machine carries the label `oma-managed=true`, so
`boxd machine list --label oma-managed=true` finds leftovers.

Not implemented: native Memory Store mounts (file sync works), session output
mounts (use `FILES_S3_*`), environment snapshots, portable checkpoints (boxd
snapshots are not mapped), a provider firewall (boxd's egress allowlist is not
mapped), and `startProcess` (callers fall back to `exec`).

## Tests

Run the unit tests without a boxd account:

```sh
pnpm --filter @open-managed-agents/sandbox-adapter-boxd test
pnpm --filter @open-managed-agents/sandbox-adapter-boxd test:coverage
pnpm --filter @open-managed-agents/sandbox-adapter-boxd typecheck
```

They run the adapter against a fake of the SDK that follows the behaviour the
real SDK showed against live machines.

The live certification creates real machines and deletes each one at the end.
It checks commands, exit codes, environment, files (including a 5 MiB round
trip), live duplex stdio, `kill`, detached processes, timeouts, delete, the
error for a wrong API key, and the v2 lifecycle: acquire, vendor exec with
stdin, a missing file, a managed process's clean environment, keepAlive,
list, pause and resume (a process and files survive), and release:

```sh
BOXD_API_KEY=... pnpm --filter @open-managed-agents/sandbox-adapter-boxd test:certification
```

`BOXD_REGION`, `BOXD_ORG`, `BOXD_NAME_PREFIX` and `BOXD_LABELS` apply to these
machines too.
