# boxd adapter

`SandboxFactory` backed by [boxd](https://boxd.sh?ref=open-managed-agents)
machines, through the official
[`@boxd-sh/sdk`](https://www.npmjs.com/package/@boxd-sh/sdk) TypeScript SDK.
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

## Lifecycle

| OpenMA call | boxd |
| --- | --- |
| `sandboxFactory` | `machines.create` with `isolated: true`, labels `oma-managed`, `oma-session-id` and `oma-allocation-id`, then `waitUntilReady`. One machine per call, never reused. |
| `exec` | `machines.exec` in `/workspace`, with the Session environment and the per-call timeout. A timed-out command is stopped on the machine. |
| `spawnDuplexProcess` | `machines.streamExec`: live stdin, stdout and stderr, byte-exact, with the process's exit code. `kill` ends the call, which stops the process group. |
| `readFile*` / `writeFile*` | `machines.files.download` / `upload`. Binary safe. Relative paths resolve against `/workspace`. Upload creates missing parent directories. |
| `destroy` | `machines.delete` by the id create returned. A machine that is already gone counts as destroyed. |

Before the factory returns, it creates `/workspace`, `/oma`,
`/mnt/session/outputs` and `/mnt/memory` and gives them to the machine's
unprivileged user, and routes `apt-get` and `apt` through `sudo`, so an
Environment's `packages.apt` installs. If the machine is not ready within
`BOXD_READY_TIMEOUT_MS`, the factory deletes it and throws. If that delete
fails as well, the error names the machine id.

Auto-suspend is off on these machines, so a long, quiet command is not paused
mid-turn. boxd's idle hibernation (after hours without traffic) still
applies; the next command wakes the machine.

Machines are isolated: they never join the organization's private network,
have no metadata endpoint and hold no boxd credential. They do have outbound
internet access, which agents need for package installs. SSH is off. Every
machine also has a public HTTPS URL, `https://<machine-name>.<region>.boxd.sh`,
that forwards to port 8000 inside it: a server an agent starts on port 8000 is
reachable from the internet.

A sandbox's machine is deleted when OpenMA destroys the sandbox. If the server
stops before that, the machine stays. Every machine carries the label
`oma-managed=true`, so `boxd machine list --label oma-managed=true` finds
leftovers.

Not implemented: native Memory Store mounts (the Node server's default file
sync works), session output mounts (use `FILES_S3_*`), `startProcess` (callers
fall back to `exec`), and the runtime Port (suspend, resume, checkpoints).

## Tests

Run the unit tests without a boxd account:

```sh
pnpm --filter @open-managed-agents/sandbox-adapter-boxd test
pnpm --filter @open-managed-agents/sandbox-adapter-boxd typecheck
```

They run the adapter against a fake of the SDK that follows the behaviour the
real SDK showed against live machines.

The live certification creates real machines and deletes each one at the end.
It checks commands, exit codes, environment, files (including a 5 MiB round
trip), live duplex stdio, `kill`, detached processes, timeouts, delete, and
the error for a wrong API key:

```sh
BOXD_API_KEY=... pnpm --filter @open-managed-agents/sandbox-adapter-boxd test:certification
```

`BOXD_REGION`, `BOXD_ORG`, `BOXD_NAME_PREFIX` and `BOXD_LABELS` apply to these
machines too.
