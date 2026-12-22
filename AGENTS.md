# Agents Guide

This document covers the core concepts, lifecycle, and configuration of agents in Open Managed Agents.

---

## Storage and domain merge gates

Write the domain first, and keep core domain logic storage-independent. Tests and fixtures may use SQLite to fire behavior. Core product code must be integrated with every storage backend this repository already supports before it may be merged. That set is the project-supported backends — currently the Node PostgreSQL and MySQL control-plane paths and Cloudflare D1 — not every conceivable vendor. A local or test-only SQLite path does not certify those backends.

Do not replace a required implementation with a hard-coded SQLite-only admission check, or by rejecting a supported production database, so the requirement looks closed. Fail-closed behavior remains valid for truly unsafe or unconfigured cases, but it must expose an incomplete capability; it must not define the requirement away. Rejection or negative tests never count as positive functional acceptance. Legitimate configuration and input validation is unchanged.

Dialect or backend support is mergeable only when the actual adapter, schema or migration, composition, and the full lifecycle of the feature (including admission, publication, and cancellation where the feature has them) are wired and verified on each supported backend.

Validation must stay proportional. Small, localized changes require only targeted regressions on the affected paths. Do not rerun a full orthogonal storage × harness × topology matrix on every iteration, and do not demand repeated mutants or a full matrix as a default. Reuse already verified evidence for unchanged paths. When a change touches a shared domain contract, a storage backend, or a runtime boundary, expand coverage to those affected boundaries. Consolidate the necessary acceptance evidence before merge. This does not waive the all-supported-storage implementation gate above.

Concrete gate for a storage-backend adapter change, such as adding PostgreSQL or MySQL support: run real PostgreSQL and MySQL targeted authority tests, plus one already-working representative official harness full call chain per affected backend. That is sufficient. Do not block backend work on rerunning all twelve official harness lifecycle rows, and do not require a Cartesian product of every storage backend with every harness. Reuse existing unchanged harness evidence. If the harness protocol or harness adapter itself changes, run regressions for the affected harnesses only.

## Sandbox provider primitive merge gates

Adding or registering a sandbox provider in `apps/main-node/src/sandbox-provider.ts` is governed by the **Harness primitive completeness** gate in [CONTRIBUTING.md](CONTRIBUTING.md#harness-primitive-completeness-mandatory-merge-gate) and enforced by `scripts/check-sandbox-provider-primitives.mjs` (part of `pnpm run test:architecture`).

**Sandbox SDK v2 (`./v2` `SandboxAdapterPort`) is the sole provider interface.** Legacy v1 `sandboxFactory` and `sandboxProvider` (`SandboxProviderPort`) exports are retired and rejected by the gate — Node composes every provider directly through `sessionSandboxAdapter`. Do not merge a partial sandbox adapter that only implements `SandboxPort` shell/file calls while leaving ACP harnesses or Environment Work broken. Every registered provider must export a Sandbox SDK v2 `./v2` `SandboxAdapterPort` wired in `apps/main-node/src/components.ts` whose runtime implements `FullHarnessSandboxPort` (`SandboxPort & SandboxRuntimePort & SandboxDuplexProcessPort & SandboxManagedProcessPort`; `startManagedProcess` can delegate in one line to `startManagedProcessViaDuplex` from `@open-managed-agents/sandbox-port-kit`), degrade unsupported platform capabilities explicitly inside v2 (`{ kind: "self" }`, omitting optional `snapshotEnvironment`, port-kit fallbacks), register a profile in `packages/managed-runtime-host/src/provider-conformance.ts`, and pass a real live verification run against the provider service.

## Core Concepts

Open Managed Agents is built around a **meta-harness** architecture with four key abstractions:

### Agent

An **agent** is a configuration object that defines _what_ an AI assistant can do. It specifies the model, system prompt, available tools, skills, and optional connections to other agents or MCP servers.

Agents are versioned — every update creates a new version. Sessions bind to a specific agent version at creation time.

### Session

A **session** is a running conversation between a user and an agent. It owns an append-only **event log** stored in a Durable Object backed by SQLite. Sessions are the unit of state — agents themselves are stateless configurations.

Sessions can be streamed in real-time via SSE, resumed after crashes, and archived when complete.

### Environment

An **environment** defines the execution sandbox — what packages are installed, what networking is allowed, and what container image to use. Environments are reusable across sessions and agents.

### Vault

A **vault** is a secure credential store. Credentials in vaults are **never exposed to sandboxes** — they're injected via an outbound proxy that intercepts HTTP requests and adds authentication headers transparently.

---

## Agent Lifecycle

```
                    ┌──────────┐
                    │  Create   │  POST /v1/agents
                    └────┬─────┘
                         │
                    ┌────▼─────┐
              ┌────►│  Active   │◄────┐
              │     └────┬─────┘     │
              │          │           │
         ┌────┴───┐ ┌───▼────┐ ┌───┴─────┐
         │ Update  │ │ Archive│ │ Sessions│
         │ (new    │ │        │ │ use it  │
         │ version)│ └───┬────┘ └─────────┘
         └─────────┘     │
                    ┌────▼─────┐
                    │ Archived  │
                    └──────────┘
```

1. **Create** — `POST /v1/agents` with name, model, system prompt, and tools
2. **Use** — Create sessions referencing the agent by ID
3. **Update** — `PUT /v1/agents/:id` creates a new version; existing sessions keep their original version
4. **Archive** — `POST /v1/agents/:id/archive` soft-deletes the agent

---

## Agent Configuration

### Minimal Agent

```json
{
  "name": "Assistant",
  "model": "claude-sonnet-4-6",
  "system": "You are a helpful assistant.",
  "tools": [{ "type": "agent_toolset_20260401" }]
}
```

### Full Configuration

```json
{
  "name": "Full-Stack Developer",
  "description": "A coding agent with access to tools, skills, and external services.",
  "model": "claude-sonnet-4-6",
  "system": "You are an expert full-stack developer. Write clean, tested code.",
  "tools": [
    {
      "type": "agent_toolset_20260401",
      "default_config": { "enabled": true },
      "configs": [
        { "name": "web_search", "enabled": false }
      ]
    },
    {
      "type": "custom",
      "name": "deploy",
      "description": "Deploy the application to production",
      "input_schema": {
        "type": "object",
        "properties": {
          "environment": { "type": "string", "enum": ["staging", "production"] }
        },
        "required": ["environment"]
      }
    }
  ],
  "mcp_servers": [
    { "name": "github", "type": "url", "url": "https://mcp.github.com/sse" }
  ],
  "skills": [
    { "skill_id": "skill_xxx", "type": "prompt" }
  ],
  "callable_agents": [
    { "type": "agent", "id": "agent_yyy" }
  ],
  "model_card_id": "mc_xxx",
  "aux_model": "claude-haiku-4-5",
  "harness": "default",
  "metadata": {
    "team": "platform",
    "owner": "alice"
  }
}
```

### Configuration Fields

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | Yes | Display name for the agent |
| `description` | string | No | Human-readable description |
| `model` | string or object | Yes | Model identifier (e.g. `"claude-sonnet-4-6"`) or `{ id, speed }` |
| `system` | string | Yes | System prompt — defines the agent's behavior and persona |
| `tools` | array | No | Tool configurations (toolsets, custom tools) |
| `mcp_servers` | array | No | External MCP server connections |
| `skills` | array | No | Skill references to mount into the sandbox |
| `callable_agents` | array | No | Other agents this agent can delegate to |
| `model_card_id` | string | No | Reference to a model card for custom provider config |
| `aux_model` | string or object | No | Auxiliary model used by tools for in-process LLM work (e.g. `web_fetch` page summarization). Same shape as `model`. When unset, tools that would benefit from summarization fall back to returning raw content. |
| `aux_model_card_id` | string | No | Companion to `aux_model` — explicit model card binding when needed |
| `harness` | string | No | Harness implementation to use (default: `"default"`) |
| `metadata` | object | No | Arbitrary key-value metadata |

---

## Tools

### Built-in Toolset

The `agent_toolset_20260401` provides 8 tools designed for general-purpose agent work:

| Tool | Description | Key Behaviors |
|---|---|---|
| **bash** | Execute shell commands | 2min default timeout, 10min max. Auto-backgrounds long-running processes. SIGTERM on timeout. |
| **read** | Read files | Returns file content with line numbers. Handles binary detection. |
| **write** | Write files | Creates parent directories automatically. |
| **edit** | String replacement | Surgical find-and-replace. Fails if `old_str` not found or ambiguous. |
| **glob** | File search | Pattern matching (e.g. `**/*.ts`). Returns sorted file list. |
| **grep** | Content search | Regex search across files. Returns matching lines with context. |
| **web_fetch** | URL → markdown | Fetches a URL, converts HTML/PDF/DOCX/etc. to markdown via Workers AI `env.AI.toMarkdown()`. When `agent.aux_model` is set, large pages (>5KB) are summarized by the aux model and the full markdown is offloaded to `/oma/web/<sha>.md` (readable via the `read` tool with offset/limit). Falls back to raw curl with an explicit warning if extraction fails. |
| **web_search** | Web search | Search via Tavily API. Requires `TAVILY_API_KEY`. |

### Tool Configuration

Enable or disable individual tools:

```json
{
  "type": "agent_toolset_20260401",
  "default_config": { "enabled": false },
  "configs": [
    { "name": "bash", "enabled": true },
    { "name": "read", "enabled": true },
    { "name": "write", "enabled": true },
    { "name": "edit", "enabled": true }
  ]
}
```

Set permission policies:

```json
{
  "type": "agent_toolset_20260401",
  "configs": [
    {
      "name": "bash",
      "enabled": true,
      "permission_policy": { "type": "always_ask" }
    }
  ]
}
```

### Custom Tools

Define tools with JSON Schema input validation. Custom tools pause the session with `stop_reason: { type: "requires_action", event_ids: ["<agent.custom_tool_use id>"] }` (official CMA shape; `event_ids` lists the blocking events) and wait for the client to provide the result:

```json
{
  "type": "custom",
  "name": "send_email",
  "description": "Send an email to a user",
  "input_schema": {
    "type": "object",
    "properties": {
      "to": { "type": "string" },
      "subject": { "type": "string" },
      "body": { "type": "string" }
    },
    "required": ["to", "subject", "body"]
  }
}
```

### Derived Tools

These tools are automatically generated based on session configuration:

| Tool | Generated When | Purpose |
|---|---|---|
| `call_agent_*` | `callable_agents` configured | Delegate work to another agent |
| `mcp_*` | `mcp_servers` configured | Call MCP server tools |

(Memory stores do **not** generate bespoke tools. Each attached store is
mounted at `/mnt/memory/<store_name>/` in the sandbox and the agent uses the
standard file tools — `bash`/`read`/`write`/`edit`/`glob`/`grep` — to access
it. See [Memory Stores](#memory-stores) below.)

---

## Sessions

### Session Lifecycle

```
  POST /v1/sessions          POST /events            Harness completes
         │                        │                        │
    ┌────▼────┐             ┌─────▼─────┐           ┌─────▼─────┐
    │  idle    │────────────►│  running   │──────────►│   idle     │
    └─────────┘             └─────┬─────┘           └───────────┘
                                  │
                            (on crash)
                                  │
                            ┌─────▼─────┐
                            │   idle     │  + session.error event
                            └───────────┘
```

- **idle** — Waiting for user input
- **running** — Harness is actively processing (model calls, tool execution)
- **rescheduled** — Container is being provisioned; will resume automatically
- **terminated** — Session ended (explicit termination or error)

### Event Types

Sessions communicate through a typed event log. Events fall into four categories:

**User events** (sent by the client):

| Event | Description |
|---|---|
| `user.message` | User sends a message (text, images, documents) |
| `user.interrupt` | User interrupts a running agent |
| `user.tool_confirmation` | User allows or denies a tool call |
| `user.custom_tool_result` | User provides result for a custom tool |
| `user.define_outcome` | User defines success criteria for evaluation |

**Agent events** (emitted by the harness):

| Event | Description |
|---|---|
| `agent.message` | Agent text response |
| `agent.thinking` | Agent thinking/reasoning |
| `agent.tool_use` | Agent calls a built-in tool |
| `agent.tool_result` | Result from a tool execution |
| `agent.custom_tool_use` | Agent calls a custom tool (pauses session) |
| `agent.mcp_tool_use` | Agent calls an MCP server tool |
| `agent.mcp_tool_result` | Result from an MCP tool |

All tool-result shapes, error/exception classifications (`ToolFailureError`, unexpected throws, `deny`, `dispatched_unknown`, fence loss, interrupted placeholders, duplicate settles), and `HarnessRuntime.broadcast` writebacks are locked by one shared contract across Cloudflare and Node; see [docs/tool-result-contract.md](docs/tool-result-contract.md) (#412 / #413).

**Session events** (lifecycle signals):

| Event | Description |
|---|---|
| `session.status_running` | Harness started processing |
| `session.status_idle` | Harness finished; includes `stop_reason` |
| `session.status_rescheduled` | Waiting for container provisioning |
| `session.status_terminated` | Session ended |
| `session.error` | Error occurred (may be retryable) |

**Observability events** (spans):

| Event | Description |
|---|---|
| `span.model_request_start` | Model API call started |
| `span.model_request_end` | Model API call completed (includes token usage) |
| `span.outcome_evaluation_start` | Outcome evaluation began |

### Streaming

Sessions support real-time SSE streaming:

```bash
# SSE stream (recommended for real-time UIs)
curl -N https://your-instance/v1/sessions/{id}/events/stream \
  -H "x-api-key: $KEY"

# JSON polling
curl https://your-instance/v1/sessions/{id}/events \
  -H "x-api-key: $KEY" \
  -H "Accept: application/json"

# Content negotiation
curl https://your-instance/v1/sessions/{id}/events \
  -H "x-api-key: $KEY" \
  -H "Accept: text/event-stream"
```

### Crash Recovery

The event log enables automatic crash recovery:

1. Harness crashes mid-execution
2. SessionDO catches the error, emits `session.error`, returns to `idle`
3. Next `user.message` creates a fresh harness instance
4. New harness reads the full event log, rebuilds context, and continues

No data is lost because events are durably written to SQLite **before** being broadcast.

---

## Environments

Environments define the sandbox where tools execute:

```json
{
  "name": "data-science",
  "config": {
    "type": "cloud",
    "packages": {
      "pip": ["numpy", "pandas", "matplotlib", "scikit-learn"],
      "apt": ["ffmpeg"]
    },
    "networking": {
      "type": "unrestricted"
    }
  }
}
```

### Package Managers

| Manager | Field | Example |
|---|---|---|
| Python (pip) | `packages.pip` | `["numpy", "pandas"]` |
| Node.js (npm) | `packages.npm` | `["lodash", "express"]` |
| System (apt) | `packages.apt` | `["ffmpeg", "imagemagick"]` |
| Rust (cargo) | `packages.cargo` | `["ripgrep"]` |
| Ruby (gem) | `packages.gem` | `["rails"]` |
| Go | `packages.go` | `["golang.org/x/tools/..."]` |

### Networking

```json
{
  "networking": {
    "type": "limited",
    "allowed_hosts": ["api.github.com", "*.npmjs.org"],
    "allow_mcp_servers": true,
    "allow_package_managers": true
  }
}
```

- `allowed_hosts` accepts bare hostnames (`example.com` — exact match only, case-insensitive, trailing dot normalized) or leading wildcards (`*.example.com` — subdomains only, excluding apex). Schemes, ports, paths, IPs, and invalid wildcards are rejected with `400 invalid_request_error` on create/update.
- `allow_mcp_servers` defaults to `false`. Under `limited` networking with `allow_mcp_servers: false`, Session create/update returns `400 invalid_request_error` if the agent (or a predefined subagent) declares an MCP server whose host is not matched by `allowed_hosts`.
- `allow_package_managers` defaults to `false`. Under `limited` networking with any non-empty `packages` list, `allow_package_managers` must be `true` or create/update returns `400 invalid_request_error`.
- Under `limited` networking, `allowed_hosts` also constrains `web_fetch` and `web_search`; tool-level `allowed_domains` / `blocked_domains` can only narrow within `allowed_hosts` (otherwise Session create/update returns `400 invalid_request_error`). Legacy stored records remain readable/listable without breaking deserialization.

### Environment Status

Environments go through a build process:

- **building** — Container image is being prepared with requested packages
- **ready** — Environment is available for use
- **error** — Build failed (check logs)

---

## Vaults & Credentials

Vaults provide secure credential management with a key design principle: **credentials never enter the sandbox**.

```bash
# Create a vault
curl -s $BASE/v1/vaults \
  -H "x-api-key: $KEY" -H "content-type: application/json" \
  -d '{"name": "production-secrets"}'

# Add a GitHub token
curl -s $BASE/v1/vaults/$VAULT_ID/credentials \
  -H "x-api-key: $KEY" -H "content-type: application/json" \
  -d '{
    "display_name": "GitHub Token",
    "auth": {
      "type": "static_bearer",
      "mcp_server_url": "https://api.github.com",
      "token": "ghp_xxx"
    }
  }'
```

### Credential Types

| Type | Use Case | Injection Method |
|---|---|---|
| `static_bearer` | API tokens (GitHub, etc.) | `Authorization: Bearer` header on matching URLs |
| `mcp_oauth` | OAuth-authenticated MCP servers | Token refresh + injection via outbound proxy |
| `command_secret` | CLI tools (wrangler, aws) | Environment variable injection for matching commands |

### How It Works

1. Session is created with `vault_ids`
2. Sandbox makes an HTTP request (e.g., to `api.github.com`)
3. Outbound proxy intercepts the request
4. Proxy matches the URL against vault credentials
5. Proxy injects the appropriate auth header
6. Request reaches the external service with credentials
7. Sandbox never sees the raw token

---

## Memory Stores

Memory stores provide persistent storage for agents across sessions, aligned
with the [Anthropic Managed Agents Memory contract](https://platform.claude.com/docs/en/managed-agents/memory).
Each attached store is mounted into the sandbox at `/mnt/memory/<store_name>/`.
The agent reads and writes it with the **standard file tools**
(`bash` / `read` / `write` / `edit` / `glob` / `grep`) — there are no
bespoke `memory_*` tools.

```bash
# Create a memory store
curl -s $BASE/v1/memory_stores \
  -H "x-api-key: $KEY" -H "content-type: application/json" \
  -d '{"name": "project-knowledge", "description": "Learnings about the codebase"}'

# Attach to a session (Anthropic-aligned `instructions` field, 4096 char cap)
curl -s $BASE/v1/sessions/$SESSION_ID/resources \
  -H "x-api-key: $KEY" -H "content-type: application/json" \
  -d '{"type": "memory_store", "memory_store_id": "ms_xxx",
       "access": "read_write",
       "instructions": "Your project notes. Check before starting any task."}'
```

Then inside the session the agent does:
```bash
ls /mnt/memory/project-knowledge/
cat /mnt/memory/project-knowledge/architecture.md
echo "..." > /mnt/memory/project-knowledge/notes/2026-04-29.md
```

**Storage:** R2 holds the bytes-of-truth (key `<store_id>/<memory_path>`);
D1 holds the index + audit, kept eventually consistent via R2 Event
Notifications → Cloudflare Queue → Consumer in `apps/main`. REST API writes
update the audit row inline (strong-consistent); agent FUSE writes audit
asynchronously (typically <30s). Local dev (`wrangler dev`) does not fire
R2 events — REST writes still audit, agent FUSE writes don't.

**Sandbox credentials & sync semantics:** E2B sandboxes never receive R2 or S3
temporary credentials (`RCLONE_S3_*`, `AWS_*`). When
`OMA_STORAGE_GATEWAY_ENDPOINT` is configured on Cloudflare `SANDBOX_ADAPTER=e2b`,
`rclone-oma` authenticates against `/v1/oma/storage` using only the per-attempt
`oma_sbx_` token (with server-side `read_only` enforcement, `401` after the
attempt ends, and VFS drain at `checkpoint`, `turn_end`, and `before_stop`);
otherwise Cloudflare E2B uses control-plane copy sync over Worker R2 bindings
and Node uses control-plane `file_sync` with zero storage credentials inside
the sandbox. If a sandbox is killed mid-turn, local Memory Store edits made
since the last sync or VFS drain are lost.

**Versioning + rollback:** Every mutation creates an immutable
`memory_versions` row with the content snapshot inline (capped at 100KB).
30-day retention with the most-recent version per memory always preserved.
Rollback = retrieve the desired version's content and write it back via
`memories.update` — produces a new version naturally.

**Redact:** wipes content/path/sha on a prior version, leaving the audit
row. Refuses to redact the live head — write a new version first.

**CAS:** pass `precondition: { type: "content_sha256", content_sha256 }` on
update to refuse stale-write clobbers. Use `precondition: { type: "not_exists" }`
on create to refuse occupied paths.

**CLI:**
```bash
oma memory stores create "User Preferences" --description "Per-user prefs"
oma memory write <store-id> /preferences/formatting.md --from-file local.md
oma memory ls <store-id> --prefix /preferences/
oma memory versions <store-id> --memory-id <mem-id>
oma memory redact <store-id> <version-id>
```

---

## Multi-Agent Delegation

Agents can delegate work to other agents using `callable_agents`:

```json
{
  "name": "Lead Developer",
  "model": "claude-sonnet-4-6",
  "system": "You are a lead developer. Delegate research to the researcher agent.",
  "tools": [{ "type": "agent_toolset_20260401" }],
  "callable_agents": [
    { "type": "agent", "id": "agent_researcher" }
  ]
}
```

This generates a `call_agent_researcher` tool. When invoked, the platform:

1. Creates a child session for the target agent
2. Forwards the message
3. Waits for the child to reach `idle`
4. Returns the child's response to the parent

---

## Custom Harness

The default harness (`DefaultHarness`) handles most use cases, but you can replace it entirely:

```typescript
import type { HarnessInterface, HarnessContext } from "./harness/interface";
import { generateText } from "ai";
import { resolveModel } from "./harness/provider";

export class DataAnalysisHarness implements HarnessInterface {
  async run(ctx: HarnessContext): Promise<void> {
    const { agent, env, runtime } = ctx;

    // 1. Read conversation history
    const messages = runtime.history.getMessages();

    // 2. Custom context engineering
    //    (e.g., preserve DataFrame outputs, aggressive text compaction)
    const optimized = this.compactForDataWork(messages);

    // 3. Call the model with your strategy
    const result = await generateText({
      model: resolveModel(agent.model, env.ANTHROPIC_API_KEY),
      system: agent.system,
      messages: optimized,
      tools: ctx.tools,      // Pre-built by the platform
      maxSteps: 100,         // Data work needs more steps
    });

    // 4. Broadcast results
    for (const step of result.steps) {
      for (const content of step.content) {
        runtime.broadcast({
          type: "agent.message",
          content: [{ type: "text", text: content.text }],
        });
      }
    }
  }
}
```

Register it:

```typescript
import { registerHarness } from "./harness/registry";
registerHarness("data-analysis", () => new DataAnalysisHarness());
```

Use it:

```json
{ "name": "Data Analyst", "model": "claude-sonnet-4-6", "harness": "data-analysis" }
```

The platform handles everything else — tool construction, skill mounting, sandbox lifecycle, event persistence, crash recovery, and WebSocket broadcasting.

---

## Skills

Skills are reusable prompt fragments and files that get mounted into the sandbox and injected into the system prompt:

```bash
# Create a skill
curl -s $BASE/v1/skills \
  -H "x-api-key: $KEY" -H "content-type: application/json" \
  -d '{
    "name": "code-review",
    "type": "prompt",
    "content": "When reviewing code, check for: security vulnerabilities, performance issues, error handling gaps, and test coverage."
  }'
```

Attach skills to an agent:

```json
{
  "skills": [
    { "skill_id": "skill_xxx", "type": "prompt" }
  ]
}
```

When a session starts, skills are:
1. Resolved from storage
2. Mounted as files in the sandbox under `/oma/skills/<id>/<version>/` (outside the task workspace; ACP harnesses also register them into their native discovery directories such as `$CLAUDE_CONFIG_DIR/skills/` and `$HOME/.agents/skills/`)
3. Referenced in the platform guidance / harness system prompt channel

---

## Model Configuration

### Direct Model Reference

```json
{ "model": "claude-sonnet-4-6" }
```

### Model with Speed Setting

```json
{ "model": { "id": "claude-sonnet-4-6", "speed": "fast" } }
```

### Model Cards

For custom providers or API configurations, use model cards:

```bash
curl -s $BASE/v1/model_cards \
  -H "x-api-key: $KEY" -H "content-type: application/json" \
  -d '{
    "name": "GPT-4o via proxy",
    "provider": "openai",
    "model_id": "gpt-4o",
    "base_url": "https://my-proxy.example.com/v1"
  }'
```

Reference in agent config:

```json
{ "model_card_id": "mc_xxx" }
```

Supported providers: `anthropic`, `openai`, `custom`.

---

## Session Resources

Attach external resources to a session at runtime:

### Files

```json
{
  "type": "file",
  "file_id": "file_xxx",
  "mount_path": "/home/user/data/input.csv"
}
```

### GitHub Repositories

```json
{
  "type": "github_repository",
  "repo_url": "https://github.com/owner/repo",
  "checkout": { "type": "branch", "name": "main" },
  "credential_id": "cred_xxx",
  "access": "read_write"
}
```

### Memory Stores

```json
{
  "type": "memory_store",
  "memory_store_id": "ms_xxx"
}
```

---

## Outcome Evaluation

Define success criteria and let the platform evaluate whether the agent achieved them:

```json
{
  "events": [{
    "type": "user.define_outcome",
    "description": "The test suite should pass with 100% coverage",
    "rubric": "1. All tests pass (npm test exits 0)\n2. Coverage report shows 100%\n3. No skipped tests",
    "max_iterations": 5
  }]
}
```

The platform will:
1. Run the agent
2. Evaluate the outcome against the rubric
3. If `needs_revision`, provide feedback and re-run
4. Repeat until `satisfied` or `max_iterations_reached`

Events emitted: `span.outcome_evaluation_start`, `session.outcome_evaluated`.

---

## Debugging & Observability

When investigating platform or agent issues, follow this loop. **Do not skip steps.**

```
1. Define Observation
   - What exactly needs to be observed to confirm or deny the hypothesis?
   - Add logs (console.log) at specific points BEFORE deploying
   - Decide what metrics to check: response time, event count, error messages, container status

2. Measure
   - Deploy with logs
   - Collect actual data: wrangler tail, curl, observation scripts
   - Record exact timestamps, counts, error messages

3. Diagnose
   - Compare observation with expectation
   - Match → hypothesis confirmed, proceed with fix
   - Mismatch → new hypothesis, back to step 1
```

**Rules:**
- One change per deploy. Verify before stacking changes.
- Never assume the cause — observe first.
- `wrangler tail <worker-name>` shows real-time Durable Object logs. Use it.
- Read dependency source code (`node_modules/agents/`, `@cloudflare/sandbox`) instead of guessing behavior.

---

## Releasing Public `@openma/*` Packages

We use [changesets](https://github.com/changesets/changesets) for the four
public npm packages (`@openma/cli`, `@openma/core`, `@openma/sdk`, and
`@openma/server`). Internal `@open-managed-agents/*` packages never publish.

**Per PR (only if you touched `packages/cli`, `packages/core`, `packages/sdk`, or `packages/server`):**

```bash
pnpm changeset
# pick package(s) → patch / minor / major → write a one-line changelog
git add .changeset/ && git commit && git push
```

The interactive prompt produces a `.changeset/<random>.md` file. Commit it
along with your code change. PRs that only touch console / workers / docs /
internal packages don't need a changeset.

CI job `release-check` runs in parallel with `verify` and does not install
dependencies. It fails when shipped `packages/cli`, `packages/core`,
`packages/sdk`, or `packages/server` files (`src/`, `README.md`, runtime
dependencies) change without a changeset, and
when a minor or major changeset or version bump lacks the `release:minor` or
`release:major` label. Patch bumps need no label. `pnpm changeset --empty`
opts out. A version-bump PR must also have a CHANGELOG entry covering every
shipped pull request since the previous `@openma/<name>@*` tag. The publish
job runs `node scripts/release-check.mjs --publish` before `pnpm release`;
that check does not change how versions are bumped or published.

**After your PR merges:**

1. `release.yml` automatically opens a "Version Packages" PR that bumps
   versions and updates `CHANGELOG.md` based on the accumulated changesets
2. Review the bump + changelog, merge that PR
3. `release.yml` runs again — version-pr job is auto, **publish job needs
   one production-environment approval** (the only manual gate)
4. Packages publish to npm via OIDC trusted publisher (no NPM_TOKEN); tag
   is auto-derived from the version (`-beta.N` → beta tag, plain → latest)

**Prerelease (beta) flow:**

```bash
pnpm changeset pre enter beta   # next bumps become 0.x.y-beta.N → tag=beta
# … work, ship, gather feedback …
pnpm changeset pre exit         # next Version Packages PR rolls to stable
```

Detailed flow + troubleshooting in [`docs/release-process.md`](docs/release-process.md).
The trusted publisher config on npmjs.com must list `release.yml` for both
public packages; without it the publish step 401s.
