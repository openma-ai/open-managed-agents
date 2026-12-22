# LLM Traffic-Replay Case Matrix

> Tracking issue: [#516](https://github.com/openma-ai/open-managed-agents/issues/516)

This suite sits between fast mock-only PR checks and release real-LLM certification. It replays recorded, strictly redacted HTTP + SSE LLM traffic against the real Node control plane (`apps/main-node`) through the exact same provider SDK, HTTP transport, auth header, retry, and SSE parsing code paths that real model calls traverse — without making live network calls or spending tokens.

---

## 1. Three-Tier Verification Model

| Tier | Trigger | LLM Traffic | Scope & Purpose |
|---|---|---|---|
| **Tier 1: PR `verify`** | Every PR / merge queue (`.github/workflows/ci.yml`) | Offline only (unit mocks + deterministic traffic-replay cassettes; **never** live LLMs) | Fast deterministic correctness, protocol parity, structural lint, storage & runtime tests, and the offline LLM traffic-replay suite |
| **Tier 2: LLM Traffic-Replay Matrix** | Scheduled daily + manual dispatch (`.github/workflows/llm-traffic-replay.yml`) & included in Node unit verification | Replayed HTTP/SSE cassettes from release-round captures (`127.0.0.1` loopback only) | Broad end-to-end behavioral matrix across Anthropic Messages SSE, OpenAI Responses SSE, sandbox tools, deployments, custom tools, auth/tenant isolation, retries, faults, and streaming fidelity |
| **Tier 3: Release Real-LLM Certification** | Release cuts / explicit operator opt-in (`OMA_LIVE_LLM=1`, `test/e2e/release-gate.sh`, `apps/main-node/test/live/`) | Real upstream model providers | Live model behavior certification and refreshing the Tier 2 cassette store |

---

## 2. Architecture & File Layout

- **Harness & Helpers** (`apps/main-node/test/helpers/llm-traffic-replay/`):
  - `schema.ts` — Versioned Zod schema (`schemaVersion: "1.0"`) and `parseCassette()` strict validator.
  - `redactor.ts` — Scrubs sensitive headers (`x-api-key`, `authorization`, `cookie`, `set-cookie`, `x-oma-sandbox-token`, etc.), URL credentials/query tokens, and embedded token patterns (`sk-ant-*`, `sk-*`, `oma_*`, `ghp_*`, JWTs, AWS keys), plus `assertNoLeakedSecrets()`.
  - `store.ts` — Loads and saves `<caseId>.cassette.json` files with strict schema validation, filename-to-`caseId` verification, and secret leak checks.
  - `replay-server.ts` — Loopback HTTP/1.1 replay server (`startLlmReplayServer`) and drop-in `fetch` interceptor (`createLlmReplayFetch`) with deterministic turn-by-turn request assertions, SSE frame timing fidelity, model-card capability probe handling, hang/timeout simulation, and fail-closed exhaustion/origin guards.
  - `recorder.ts` — Live recording HTTP proxy (`startLlmRecordingProxy`) and fetch wrapper (`createRecordingFetch`) gated by `OMA_RECORD_LLM_TRAFFIC=1`.
  - `control-plane-harness.ts` — Boots an in-process Node control plane (`createNodeControlPlane` + SQLite + `local-subprocess` Sandbox SDK v2 adapter + loopback HTTP server) while enforcing loopback-only model card URLs.
- **Cassette Store**: `apps/main-node/test/traffic-replay/cassettes/*.cassette.json`
- **Suites**:
  - `apps/main-node/test/traffic-replay/replay-harness.test.ts` — Unit tests for schema validation, redaction, store checks (validating every committed cassette), replay server/interceptor assertions, and recorder round-trips.
  - `apps/main-node/test/traffic-replay/case-matrix.test.ts` — End-to-end 8-category case matrix against `apps/main-node`.

---

## 3. Cassette Format (`schemaVersion: "1.0"`)

Each cassette lives at `apps/main-node/test/traffic-replay/cassettes/<caseId>.cassette.json` and must satisfy `cassetteSchema` (`schema.ts`) and `assertNoLeakedSecrets()` (`redactor.ts`):

```json
{
  "schemaVersion": "1.0",
  "caseId": "agents-streaming-basic",
  "category": "agents-run",
  "description": "Human-readable scenario summary",
  "protocol": "anthropic",
  "metadata": {
    "recordedModel": "claude-sonnet-4-5",
    "recordedAt": "2026-12-20T00:00:00.000Z",
    "source": "release-certification-capture",
    "redacted": true,
    "tags": ["anthropic", "streaming"]
  },
  "turns": [
    {
      "turn": 1,
      "description": "Ordered turn description",
      "request": {
        "method": "POST",
        "path": "/v1/messages",
        "model": "claude-sonnet-4-5",
        "stream": true,
        "requiredHeaders": ["anthropic-version"],
        "minMessages": 1,
        "expectBodyContains": ["expected prompt text"],
        "expectToolNames": [],
        "expectToolResultContains": [],
        "recordedHeaders": {
          "x-api-key": "[REDACTED]"
        }
      },
      "response": {
        "status": 200,
        "headers": {
          "content-type": "text/event-stream; charset=utf-8"
        },
        "bodyType": "sse",
        "events": [
          { "event": "message_start", "delayMs": 0, "data": { "..." : "..." } }
        ]
      }
    }
  ]
}
```

Supported response `bodyType` variants:
- `"sse"` — Ordered SSE events with optional `event`, `id`, `retry`, `delayMs`, plus optional `rawSuffix` and `destroySocketAfterBody` for truncated/malformed stream testing.
- `"json"` — Structured JSON response body (e.g., 429/500/503 error payloads or non-streaming completions).
- `"text"` — Raw text response body (e.g., gateway HTML/plain error pages).
- `"hang"` — Holds the connection open for `hangMs` (abortable on client timeout) to test real request-timeout recovery.

Strict fail-loud invariants:
- Turns must be contiguous starting at `1`.
- Every incoming request must satisfy all request assertions for the current turn, or the replay server fails loudly with a structured diagnostic diff (`ReplayAssertionError`).
- Exhausted cassettes never invent fallback replies (`replay_exhausted_error`).
- Loading or saving any cassette with an unredacted credential throws `CassetteRedactionError`.

---

## 4. Case Matrix Coverage

| # | Category | Cassette(s) | Protocol | What It Verifies End-to-End |
|---|---|---|---|---|
| 1 | `agents-run` | `agents-streaming-basic` | Anthropic | Model card probe, agent/session creation, live SSE streaming (`event_deltas[]=agent.message`), canonical `agent.message`, `span.model_request_start/end` token usage, and JSON polling parity |
| 2 | `deployments-run-now` | `deployments-run-now` | Anthropic | `POST /v1/deployments` creation, manual `POST /v1/deployments/:id/run`, `GET /v1/deployment_runs/:id`, launched managed session executing `initial_events` against replayed LLM traffic |
| 3 | `sessions-sandbox-tools` | `sessions-sandbox-tools` | Anthropic | 3-turn built-in tool loop (`write` → `read` + `bash` → final summary) executed inside the real `local-subprocess` sandbox with file verification on disk |
| 4 | `custom-tool-pause-resume` | `custom-tool-pause-resume` | Anthropic | Custom tool `approve_release` pauses with `requires_action` + `event_ids`, refuses premature Turn 2, then resumes on `user.custom_tool_result` |
| 5 | `auth-tenant-isolation` | `auth-tenant-isolation` | Anthropic | Real `AUTH_DISABLED=0` auth middleware: 401 on missing/invalid API keys, valid Tenant Alpha replayed session, strict 404 + empty-list cross-tenant isolation for Tenant Beta |
| 6 | `error-retry-recovery` | `error-429-retry-recovery`, `error-timeout-malformed-recovery` | Anthropic | Provider-level 429 + 503 retries with `retry-after-ms`, session-level 429 `retrying` + `session.status_rescheduled` recovery, client `timeoutMs` hang retry, and mid-stream fault settling to `retries_exhausted` with clean follow-up recovery |
| 7 | `multiturn-streaming` | `multiturn-thinking-streaming` | Anthropic | Extended `thinking` blocks + signature deltas + multi-chunk `text_delta` live previews (`event_start` / `event_delta` separated by `event_id`) and multi-turn conversation context preservation |
| 8 | `openai-agents-compat` | `openai-agents-sse-compat` | OpenAI | Real OpenAI Responses API (`/v1/responses`) SSE replay through `/openai/v1/agents/sessions` using the official `openai` SDK with live SSE streaming and `fetch_weather` function tool execution |

---

## 5. Running Locally

Run the full traffic-replay unit suite and 8-category case matrix (completely offline, deterministic, typically < 10s):

```bash
pnpm run test:traffic-replay
```

Typecheck the replay harness and tests:

```bash
pnpm --filter @open-managed-agents/main-node exec tsc --project tsconfig.traffic-replay.json
```

---

## 6. Adding a New Case

1. Pick a descriptive lowercase `caseId` (e.g., `sessions-subagent-delegation`) and create `apps/main-node/test/traffic-replay/cassettes/<caseId>.cassette.json` matching `schemaVersion: "1.0"` (or capture it with the recorder below).
2. Add strict request matchers (`path`, `model`, `stream`, `minMessages`, `expectBodyContains`, `expectToolNames`, `expectToolResultContains`) so regressions in request serialization fail loudly.
3. Add a test case in `apps/main-node/test/traffic-replay/case-matrix.test.ts` that boots the Node control plane, points the workspace model card at `replay.baseUrl` (or `replay.openAIBaseUrl`), asserts end-to-end control-plane state, and calls `replay.assertAllTurnsConsumed()`.
4. Run `pnpm run test:traffic-replay` and `pnpm run test:architecture` (`replay-harness.test.ts` automatically validates every committed cassette for schema compliance and zero secret leakage).

---

## 7. Refreshing Recordings During Real-LLM Certification

When a release real-LLM certification round runs and you want to capture fresh upstream wire traffic:

```bash
# Example: capture fresh Anthropic traffic through the recording proxy
OMA_RECORD_LLM_TRAFFIC=1 \
ANTHROPIC_API_KEY="sk-ant-..." \
ANTHROPIC_BASE_URL="https://api.anthropic.com" \
pnpm --filter @open-managed-agents/main-node exec tsx -e '
import { resolveLiveRecordingTarget, startLlmRecordingProxy } from "./test/helpers/llm-traffic-replay/index.js";

const target = resolveLiveRecordingTarget("anthropic");
const proxy = await startLlmRecordingProxy({
  caseId: "agents-streaming-basic",
  category: "agents-run",
  description: "Captured during release certification",
  protocol: "anthropic",
  upstreamBaseUrl: target.upstreamBaseUrl,
  extraSecrets: [target.providerApiKey],
});

console.log("Point workspace model card base_url to:", proxy.baseUrl);
// Run certification scenario against the proxy, then call:
// const writtenPath = proxy.save();
// await proxy.close();
'
```

For OpenAI Responses cassettes (`protocol: "openai"`):

```bash
OMA_RECORD_LLM_TRAFFIC=1 \
OPENAI_API_KEY="sk-..." \
OPENAI_BASE_URL="https://api.openai.com" \
# Pass proxy.openAIBaseUrl as the model card base_url
```

Before committing refreshed cassettes:
1. Run `pnpm run test:traffic-replay` (automatically validates schema compliance and runs `assertNoLeakedSecrets` on every cassette in `cassettes/`).
2. Inspect `git diff apps/main-node/test/traffic-replay/cassettes/` to confirm all credentials appear as `[REDACTED]` and request matchers stay tight.
