# ADR 0014: Provision the Session sandbox at create time; wall tools, not the model

**Status**: Proposed (2026-11-02)
**Owner**: @hrhrng
**Tracking**: [#390](https://github.com/openma-ai/open-managed-agents/issues/390)
**Supersedes**: None
**Related**: [`0005-self-hosted-worker-runtime-resources.md`](0005-self-hosted-worker-runtime-resources.md),
[`0006-session-execution-authority.md`](0006-session-execution-authority.md),
[`0008-provider-environment-worker-installations.md`](0008-provider-environment-worker-installations.md),
PR [#362](https://github.com/openma-ai/open-managed-agents/pull/362) (Pi background sandbox),
PR [#373](https://github.com/openma-ai/open-managed-agents/pull/373) (OpenSandbox lifecycle),
research gist [hrhrng/d626f288…](https://gist.github.com/hrhrng/d626f2884e9cda6e47789fca931c0af1)

---

## Context

The harness runs outside the sandbox. Only sandbox-backed tools (shell, file
operations, anything that reads `/workspace`) need a live, prepared sandbox.
Today the model waits for the sandbox anyway.

Current behaviour on `main`:

- **Session create does not start a sandbox.**
  - Node: `main-node` always wires a Session Execution worker, so
    `NodeManagedSessionRuntimeAdapter.sessionStarted` returns without calling
    the driver (`packages/control-plane-node/src/lib/node-managed-session-runtime.ts`,
    `NodeManagedSessionRuntimeAdapter`; wiring in
    `packages/control-plane-node/src/modules/node-managed.ts`).
  - Cloudflare: `PUT /init` on the SessionDO deliberately skips warmup —
    `ctx.waitUntil(warmUpSandbox())` "dies on DO reset", so the first user
    message pays the cold start (`apps/agent/src/runtime/session-do.ts`,
    comment after `bootstrap_execution`).
  - `self_hosted` environments are routed to Environment Work at create
    (`packages/managed-agents-adapters-runtime/src/session-lifecycle-router.ts`);
    the worker owns its lifecycle. Out of scope here.
- **The first turn blocks on the sandbox before the harness runs.**
  - Node: accepting a batch calls `start()` (three attempts, exponential
    backoff, `status_rescheduled` while retrying) and only then
    `runner.accept()` (`node-managed-session-runtime.ts`).
  - Cloudflare: warmup is kicked off early but awaited before harness and
    tool construction, on purpose: "closes the first-turn race where files,
    repositories or skills were absent from the model's initial capability
    snapshot".
- **Warm reuse probes synchronously.** Before reusing a sandbox, Node's
  `start()` calls `isSandboxCurrent` and `probe()` on every turn
  (`node-managed-session-runner.ts`, `start`). ADR 0005 recovery
  (`replaceLostSandbox`) already handles a sandbox that disappears mid-turn.
- **A no-sandbox mode already exists, but only on the OpenAI Agents surface.**
  `SessionSandboxMode = "none" | "sandbox"`
  (`packages/session-runtime/src/session-sandbox.ts`) resolves to `none` only
  when the session's OpenAI Agents mapping says `environment.type: "none"`
  (`packages/openai-agents-compat/src/session-mapping.ts`).
- **Node releases a sandbox only on archive/delete.** `StopSessionExecution`
  carries `reason: "archived" | "deleted"`
  (`packages/session-runtime-contract/src/lifecycle.ts`); otherwise reclaim is
  left to provider lifetime/lease expiry.
- **PR #362** (open) makes Node start the sandbox in the background and gates
  the three executor primitives behind `ensureSandbox()`, but only for the Pi
  harness, only without `checkpoint_restore`, and still at turn time — not at
  create.

Claude Managed Agents provisions when the session is created and blocks
sandbox tools, not model output, while it is not ready. That is the model this
ADR adopts (details in the research gist).

## Restricted legacy factory adapters

The bare v1 factory deployments for Daytona, Litebox, Boxrun and Sprites are
**restricted adapters**: they have neither durable handle reattachment nor
independent Session snapshots. They do not meet lifecycle design §0.0b A.4
(recovery chain) or A.6 (vendor snapshots). A missing in-process runtime uses
the shared core recreation path with a warning, preserving main behaviour.
No provider-name branches are added to the core. This limitation does not
apply to a deployment supplying a full v2 adapter or a reattachable provider.

## Implemented recovery entry point (2026-11-10 integration)

Acquisition is centralized in `packages/session-runtime/src/session-sandbox-open.ts`:
`openSandbox → start → startNew → firstCreate`. Node callers enter through
`NodeSessionSandbox.open` in `packages/control-plane-node/src/lib/node-session-sandbox.ts`;
provider attach/wake/resume stays behind `SandboxLifecyclePort`. There is no
parallel dispatcher recovery policy or second getSandbox authority.

Current order: persisted physical handle (attach wakes paused compute), recorded
self pause point, host/record Session snapshot, then the configured Environment
preparation path. An explicit snapshot `gone` reaches the final fallback; an
exception is not evidence of absence. Classified retryable attach/self-resume
errors receive at most three calls and two backoffs of at most one second, with
fence checks. Unknown errors or exhausted retries do not retire the original
allocation. Retry count/backoff bounds do not bound provider transport duration.

`firstCreate` uses `SessionEnvironmentCache.acquire` when composed. Node
`NodeEnvironmentCache.forSession` (`lib/environment-cache.ts`) keys this cache
by workspace, image and Environment setup. A hit starts the prepared Environment
snapshot. A miss/expired/deleted entry starts the configured image, reruns setup,
and only successful preparation may publish a cache. The existing Node prepare
path in `modules/node-managed.ts` installs Environment packages then prepares
Session inputs; setup failure does not establish agent readiness. Cache builds
are best effort/asynchronous, not guaranteed complete at acquisition return.

Prepared-base fallback is **not full Session workspace restoration**. It emits
a lost-changes warning, does not mark Session-snapshot restoration, and does not
invent an agent-native completed-turn watermark. Canonical context recovery and
unknown-side-effect verification remain required; fallback is not authorization
to replay completed or unknown side effects.

Current limitations: native Session CAS holds `latestSnapshot` and `pauseRef`,
not ordered retained history. Replaced snapshots enter `pendingDiscards` and
are deleted. Node separately retains timestamped tar history in
`workspace_backups`, but this native lifecycle path does not enumerate/restore
it. Latest-to-oldest retained Session snapshot fallback is **not yet supported**
here; no synthetic history index is implied. Cross-host managed-worker discovery
is distinct from persisted physical-handle recovery. A busy OS lock without an
exact trusted locator fails safely; it never authorizes guessing a PID or
replacing the physical sandbox.

## Decision

### 1. Provisioning starts at Session create

For a Session whose execution authority is `session_execution` and whose
sandbox mode is `sandbox`, creating the Session must start sandbox
acquisition **and** preparation (resources, skills, environment packages,
workspace restore). The create response must not wait for it.

The start must be durable: it is driven by the same mechanism that drives
turns (ADR 0006 Session Execution on Node, the DO alarm/execution queue on
Cloudflare), never by a fire-and-forget promise or `waitUntil`. A replica or
DO reset loses no more than a turn would.

### 2. The wall is on sandbox tools, not on the harness

- A turn must be able to start, call the model and stream text while the
  sandbox is not ready.
- Every sandbox-backed operation must go through one readiness barrier. It
  awaits "prepared" (not merely "container up"), retries acquisition on
  failure, and has a bounded wait. On timeout or exhausted retries the
  operation fails as a **tool error** in the turn, not as a turn-level
  `session.error`.
- Tools that do not touch the sandbox (custom tools, MCP tools,
  `call_agent_*`, and any host-side tool) must not wait on the barrier. Each
  built-in tool declares whether it is sandbox-backed; the runtime must not
  guess.
- Post-turn work that needs the sandbox (memory/output sync, checkpoint
  publish) runs only if the sandbox became ready during the turn
  (as in #362's `sandboxReady`).

### 3. The first-turn capability snapshot comes from configuration

The tool list and the system prompt of a turn must be derivable from the
agent version, session resources and environment config alone. They must not
depend on probing a prepared sandbox. This replaces the reason Cloudflare
awaits warmup today: the model sees mount paths, skills and repositories
because they are declared, and the barrier guarantees they are present before
the first tool that reads them runs.

### 4. Resume does not probe on the turn path

Reusing a warm sandbox must not synchronously probe before the model starts.
Liveness is checked at the barrier (first sandbox operation of the turn); a
lost sandbox goes through ADR 0005 recovery.

### 5. Modes and authorities are unchanged

- `none` sessions (OpenAI Agents `environment.type: "none"`) provision
  nothing and have no wall. Native `/v1` sessions remain sandboxed; this ADR
  does not add a native `none`.
- A Session's sandbox mode does not change after create.
- `self_hosted` / Environment Work keeps its current behaviour. Its one
  authority is the official Work claim (ADR 0005, amended 2026-11-09): the
  sandbox token and the restore pointer live on the Work row and end with the
  claim. A Session sandbox's single authority is its Session Execution
  attempt. There is no separate runtime resource fence on either lane.


### 6. New sandbox port shape (`packages/sandbox`)

ADR 0014 defines a new runtime-agnostic sandbox port in `packages/sandbox`
(today `packages/sandbox/src/ports.ts`) — "our port SDK". Callers use only
this shape.

**Readiness is first-class.** The port exposes a provision step that Session
create starts (not awaited), and a readiness wait bounded by timeout/signal.
"Ready" means prepared (resources, skills, env packages, workspace restore),
not merely container up.

### 7. Persistence capabilities are declared, not probed

Each persisted resource declares its strategy and durability via the existing
vocabulary, and is backed by the matching narrow primitive port:

- Workspace: `WorkspaceStrategy`
  (`durable_mount` / `retained_runtime` / `checkpoint_restore` / `ephemeral`)
- Session outputs: `OutputStrategy`
- Memory stores: `nativeMemoryStoreMount` when declared
- Runtime suspend/checkpoint and prepared base: durable / best_effort as
  declared

Missing capability is reported as unsupported, never faked. Do not detect
optional methods with `typeof x === "function"` on RPC stubs (always true on
Workers RPC) — capability comes from declarations only.

#### Amendment: E2B v2 storage over the sandbox token (#572, #618)

E2B v2 sandboxes never mint or inject R2/S3 temporary credentials (`:s3:`,
`RCLONE_S3_*`, and `createR2TemporaryCredentials` are retired):

- When `OMA_STORAGE_GATEWAY_ENDPOINT` is configured on Cloudflare
  `SANDBOX_ADAPTER=e2b`, `e2bObjectStorage` mounts `/mnt/memory/<name>` and
  `/mnt/session/outputs` via `/usr/local/bin/rclone-oma` (`:oma:` remote)
  authenticated solely by the current execution attempt's `OPENMA_SANDBOX_TOKEN`
  (`oma_sbx_`). The gateway verifies the token, attempt lease, session
  membership, and `read_only` access server-side on every request, and rejects
  writes with `401` once the attempt ends or rotates. Writable `:oma:` mounts
  drain VFS write-back via the root-only RC socket at `checkpoint`, `turn_end`,
  and `before_stop`.
- When `OMA_STORAGE_GATEWAY_ENDPOINT` is unset, Cloudflare `SANDBOX_ADAPTER=e2b`
  uses control-plane copy sync (`createSyncStorage`) over Worker R2 bindings
  (`MEMORY_BUCKET`, `FILES_BUCKET`) — zero storage credentials enter the
  sandbox.
- **Killed-sandbox boundary:** if a sandbox is killed or disappears before the
  next sync or VFS write-back drain, local Memory Store edits made since the
  last sync/drain are lost. Committed edits from other Sessions remain intact in
  the store and appear on the next sync or mount.

### 8. Legacy compatibility wrapper

Existing adapters (E2B, Daytona, OpenSandbox, BoxRun, LiteBox,
local-subprocess, Cloudflare) keep working through one legacy compatibility
wrapper that maps current methods onto the new shape:

- backup/restore → `checkpoint_restore`
- managed lifecycle snapshot; outputs mount durability; native memory mount
  only when declared; runtime port passthrough; else ephemeral
- wraps legacy `start` + orchestrator.provision as lazy readiness

Callers only use the new shape. The wrapper is deprecated and removed after
adapters migrate natively.

### 9. Shared semantics; dual-runtime certification

Shared semantics stay in shared code (barrier, timeout, retry,
tool-error-not-session.error, post-turn sync only if ready). Cloudflare and
Node differ only in triggers and storage adapters (standing user lock). One
shared port-level certification suite (the test list in Consequences) runs
against both wrapped legacy adapters and native ones.

Turn execution follows the same rule (#545). The business decisions of one
turn are one implementation in `packages/session-runtime`, Node's where the
hosts differed: which event runs and how a `session.updated` resume continues
(`classifyTurnInput`), requires_action answer filtering
(`planRequiresActionAnswers`), retry and failure endings (`runTurnAttempts`,
`settleTurnFailure`) and the idle ending (`finishTurn`). Interrupt has one
meaning on both: an idle lane, idle requires_action included, is left as it
is, and queued inputs survive. Its steps are infrastructure: on Cloudflare
the SessionDO records the interrupt and ends the lane through `interruptTurn`;
on Node the execution worker owns the durable interrupt and the runner only
aborts its running turn, which emits its own idle. Only platform
infrastructure stays per host: checkpoint, restore and barrier, sandbox
acquisition, DO state / queue / turn-marker storage, and the wire shape of
events. The one kept difference is failure
classification: a Payment / Auth / Config failure terminates the Session on
Cloudflare (`retry_status: terminal`) and ends only the turn on Node, which
has no terminated state.

### 10. Cloudflare is the first native implementation

Dogfood the new port on `@cloudflare/sandbox` 1.0 helpers with our own
`OmaSandbox` DO (official migrate guide:
https://developers.cloudflare.com/sandbox/sdk/migrate/). Pin the SDK worker
package and image shim versions equal and check them in CI. Remaining 0.x-era
optional methods (`gitCheckout`, `startProcess`, `exec` timeout) get explicit
semantics in the new port.

## Consequences

- First text arrives without cold-start latency; the first sandbox tool waits
  at most the remaining provisioning time instead of the whole of it.
- A Session that is created and never used now holds a sandbox. Node
  currently has no idle reclaim before archive/delete, so this needs an
  explicit unused-provision TTL (open question 3) or the cost lands on
  provider lifetime limits.
- Provisioning failures surface later and in a different place: as a tool
  error inside a turn rather than as `status_rescheduled` before it. Clients
  that treat `rescheduled` as "sandbox starting" must be told (docs + SDK).
- Tool definitions must become config-derived on Cloudflare; any tool or
  prompt fragment that today reads the prepared sandbox has to move.
- Tests must cover: text-only turn with a never-ready sandbox; tool call
  during provisioning; provisioning failure then success on retry; DO/replica
  reset during create-time provisioning; resume after provider reclaim.

## Alternatives considered

- **Keep lazy provisioning at first accept (status quo).** Every first turn
  pays the full cold start, text included.
- **Overlap at accept only (PR #362 generalized).** Hides the cold start
  behind the first model call but still starts late; kept as rollout step 1,
  not the end state.
- **Fire-and-forget warmup at create.** Already rejected on Cloudflare: it
  dies on DO reset.
- **Block create until the sandbox is ready.** Moves the cold start into the
  create call; clients that create then immediately send see no gain.
- **Make native sessions `none` by default and provision on first tool.**
  Changes `/v1` semantics and still pays the cold start at the first tool.

## Open questions

1. **Where does the Node sandbox live?** The runner keeps sandboxes in
   process memory, and the Session Execution lease can land on any replica.
   Does create-time provisioning admit a dedicated execution under ADR 0006,
   and how does the next turn find that replica (affinity, or a sandbox
   handle reattachable from any replica)?
2. **`checkpoint_restore` needs an execution fence.** Restoring the workspace
   requires a Session Execution fence (`acquireSandbox`). Does create-time
   provisioning take a provisioning fence, or does it only acquire the
   container and defer `materialize`/`attach` to the first turn?
3. **Unused-provision TTL.** Default value, and whether it is per
   environment.
4. **Status projection.** Should `session.status_rescheduled` be emitted when
   a tool is actually blocked on the wall, or never during a running turn?
5. **Barrier timeout.** Default bound, and whether the model gets a hint
   ("sandbox still starting, retry") instead of a plain error.
6. **Port method surface for 0.x leftovers.** Exact signatures and failure
   modes for `gitCheckout`, `startProcess`, and bounded `exec` on the new
   port (beyond "explicit semantics").
7. **Capability declaration home.** Whether persistence capability records
   live on the adapter factory, the sandbox handle, or both.

## Rollout

1. Settle the new port shape in `packages/sandbox` (readiness, declared
   persistence capabilities, legacy compat wrapper) and dogfood it as the
   first native implementation on Cloudflare with `@cloudflare/sandbox` 1.0 /
   `OmaSandbox`. Add the shared port-level certification skeleton (wrapped
   legacy + typed CF stub). Do not yet move provisioning to Session create or
   change Node behaviour beyond wrapping.
2. Generalize #362's barrier on Node to all harnesses (not only Pi), keeping
   accept-time start, via the new port / wrapper. Verify with the tests listed
   above.
3. Cloudflare: make tool definitions config-derived, then replace the
   pre-harness `await warmUpSandbox()` with the barrier.
4. Remove the synchronous reuse probe from the turn path on Node.
5. Move the start to Session create on both runtimes, after open questions
   1–3 are answered.
6. Migrate remaining adapters onto the native port; deprecate and remove the
   legacy wrapper.
7. Document the behaviour in `docs/` and the SDK; fold the research matrices
   from the gist into `docs/` as reference, not into this ADR.
