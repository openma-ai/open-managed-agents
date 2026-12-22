import { readFileSync } from "node:fs";
import { join } from "node:path";
import OpenAI from "openai";
import type { AgentSessionEvent } from "openai/resources/beta/agents/agents";
import { afterEach, describe, expect, it } from "vitest";

import {
  bootReplayControlPlane,
  collectSseStream,
  loadCassette,
  startLlmReplayServer,
  type LlmReplayServer,
  type ReplayControlPlaneHandle,
} from "../helpers/llm-traffic-replay";

const activeReplays: LlmReplayServer[] = [];
const activeControlPlanes: ReplayControlPlaneHandle[] = [];

afterEach(async () => {
  await Promise.all(activeControlPlanes.splice(0).reverse().map((cp) => cp.dispose()));
  await Promise.all(activeReplays.splice(0).reverse().map((replay) => replay.close()));
});

async function setupReplay(caseId: string): Promise<LlmReplayServer> {
  const cassette = loadCassette(caseId);
  const replay = await startLlmReplayServer(cassette, { timingMode: "capped", maxDelayMs: 5 });
  activeReplays.push(replay);
  return replay;
}

async function setupControlPlane(
  options: Parameters<typeof bootReplayControlPlane>[0] = {},
): Promise<ReplayControlPlaneHandle> {
  const handle = await bootReplayControlPlane(options);
  activeControlPlanes.push(handle);
  return handle;
}

describe("LLM traffic-replay case matrix (Node control plane)", () => {
  // Category 1: Agents create & basic streaming/non-streaming run
  it("1. agents create & Anthropic Messages SSE streaming run with token usage spans", async () => {
    const replay = await setupReplay("agents-streaming-basic");
    const cp = await setupControlPlane();

    const card = await cp.registerModelCard({
      modelId: "claude-sonnet-4-5",
      provider: "ant",
      baseUrl: replay.baseUrl,
    });
    expect(card.status).toBe(201);
    expect(card.body.probe).toEqual({ ok: true });
    expect(replay.probeCount).toBe(1);

    const envRes = await cp.requestJson<{ id: string }>("/v1/environments", {
      body: { name: "replay-basic-env", config: { type: "cloud", networking: { type: "unrestricted" } } },
    });
    expect(envRes.status, envRes.rawText).toBe(201);

    const agentRes = await cp.requestJson<{ id: string; version: number; model: { id: string } }>("/v1/agents", {
      body: {
        name: "Replay Basic Agent",
        model: "claude-sonnet-4-5",
        system: "Be concise.",
      },
    });
    expect(agentRes.status, agentRes.rawText).toBe(201);
    expect(agentRes.body.model).toMatchObject({ id: "claude-sonnet-4-5" });

    const sessionRes = await cp.requestJson<{ id: string }>("/v1/sessions", {
      body: {
        agent: { type: "agent", id: agentRes.body.id, version: agentRes.body.version },
        environment_id: envRes.body.id,
      },
    });
    expect(sessionRes.status, sessionRes.rawText).toBe(201);
    const sessionId = sessionRes.body.id;

    // Stream real SSE deltas + canonical events while sending the user message.
    const sseMessages = await collectSseStream(
      `${cp.baseUrl}/v1/sessions/${sessionId}/events/stream?event_deltas[]=agent.message`,
      {
        onConnected: async () => {
          const sendRes = await cp.requestJson(`/v1/sessions/${sessionId}/events`, {
            body: {
              events: [
                {
                  type: "user.message",
                  content: [{ type: "text", text: "Confirm traffic replay streaming is operational." }],
                },
              ],
            },
          });
          expect(sendRes.status, sendRes.rawText).toBe(200);
        },
        stopWhen: (events) =>
          events.some(
            (ev) =>
              ev.event === "session.status_idle" &&
              (ev.data as { stop_reason?: { type?: string } })?.stop_reason?.type === "end_turn",
          ),
      },
    );

    const streamedTypes = sseMessages.map((m) => m.event);
    expect(streamedTypes).toContain("session.status_running");
    expect(streamedTypes).toContain("span.model_request_start");
    expect(streamedTypes).toContain("agent.message");
    expect(streamedTypes).toContain("span.model_request_end");
    expect(streamedTypes).toContain("session.status_idle");

    // Non-streaming JSON polling readback verifies canonical event log & token usage spans.
    const events = await cp.listSessionEvents(sessionId);
    const assistantMsg = events.find((e) => e.type === "agent.message") as {
      content?: Array<{ type: string; text?: string }>;
    };
    expect(assistantMsg?.content).toEqual([
      { type: "text", text: "Traffic replay streaming is operational: AGENTS_STREAM_OK." },
    ]);

    const spanEnd = events.find((e) => e.type === "span.model_request_end") as {
      model_usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };
    expect(spanEnd?.model_usage).toMatchObject({
      input_tokens: 142,
      output_tokens: 19,
      cache_read_input_tokens: 64,
      cache_creation_input_tokens: 24,
    });

    replay.assertAllTurnsConsumed();
  });

  // Category 2: Deployments create & run-now execution
  it("2. deployments create & manual run-now launches a managed session and completes via recorded LLM reply", async () => {
    const replay = await setupReplay("deployments-run-now");
    const cp = await setupControlPlane();

    const card = await cp.registerModelCard({
      modelId: "claude-sonnet-4-5",
      provider: "ant",
      baseUrl: replay.baseUrl,
    });
    expect(card.status).toBe(201);

    const envRes = await cp.requestJson<{ id: string }>("/v1/environments", {
      body: { name: "replay-deploy-env", config: { type: "cloud", networking: { type: "unrestricted" } } },
    });
    expect(envRes.status, envRes.rawText).toBe(201);

    const agentRes = await cp.requestJson<{ id: string; version: number }>("/v1/agents", {
      body: {
        name: "Nightly Deployment Monitor",
        model: "claude-sonnet-4-5",
        system: "Produce concise deployment readiness summaries.",
      },
    });
    expect(agentRes.status, agentRes.rawText).toBe(201);

    const deployRes = await cp.requestJson<{ id: string; status: string }>("/v1/deployments", {
      body: {
        name: "nightly-readiness-check",
        agent: { type: "agent", id: agentRes.body.id, version: agentRes.body.version },
        environment_id: envRes.body.id,
        schedule: {
          type: "cron",
          expression: "0 9 * * *",
          timezone: "UTC",
        },
        initial_events: [
          {
            type: "user.message",
            content: [{ type: "text", text: "Generate nightly deployment readiness report for build-516." }],
          },
        ],
      },
    });
    expect(deployRes.status, deployRes.rawText).toBe(201);
    expect(deployRes.body.status).toBe("active");

    const runRes = await cp.requestJson<{
      id: string;
      deployment_id: string;
      session_id: string;
      trigger_context: { type: string };
      error: unknown;
    }>(`/v1/deployments/${deployRes.body.id}/run`, { method: "POST" });
    expect(runRes.status, runRes.rawText).toBe(200);
    expect(runRes.body).toMatchObject({
      id: expect.stringMatching(/^drun_/),
      deployment_id: deployRes.body.id,
      session_id: expect.stringMatching(/^session_/),
      trigger_context: { type: "manual" },
      error: null,
    });

    const retrievedRun = await cp.requestJson(`/v1/deployment_runs/${runRes.body.id}`);
    expect(retrievedRun.status).toBe(200);
    expect(retrievedRun.body).toMatchObject({ id: runRes.body.id, session_id: runRes.body.session_id });

    // Wait for the session launched by the deployment run-now to complete against the replay server.
    const events = await cp.waitForSessionIdle(runRes.body.session_id, { stopReasonType: "end_turn" });
    const assistantMsg = events.find((e) => e.type === "agent.message") as {
      content?: Array<{ type: string; text?: string }>;
    };
    expect(assistantMsg?.content?.[0]?.text).toContain("DEPLOYMENT_RUN_OK");
    replay.assertAllTurnsConsumed();
  });

  // Category 3: Sessions & built-in sandbox tools (multi-turn write -> read + bash -> final answer)
  it("3. sessions & built-in sandbox tools execute write, read, and bash in real sandbox across 3 replayed turns", async () => {
    const replay = await setupReplay("sessions-sandbox-tools");
    const cp = await setupControlPlane();

    await cp.registerModelCard({
      modelId: "claude-sonnet-4-5",
      provider: "ant",
      baseUrl: replay.baseUrl,
    });

    const envRes = await cp.requestJson<{ id: string }>("/v1/environments", {
      body: { name: "replay-tools-env", config: { type: "cloud", networking: { type: "unrestricted" } } },
    });
    expect(envRes.status).toBe(201);

    const agentRes = await cp.requestJson<{ id: string; version: number }>("/v1/agents", {
      body: {
        name: "Sandbox Tool Runner",
        model: "claude-sonnet-4-5",
        system: "Use write, read, and bash tools to verify workspace files.",
        tools: [
          {
            type: "agent_toolset_20260401",
            default_config: { enabled: false },
            configs: [
              { name: "write", enabled: true },
              { name: "read", enabled: true },
              { name: "bash", enabled: true },
            ],
          },
        ],
      },
    });
    expect(agentRes.status, agentRes.rawText).toBe(201);

    const sessionRes = await cp.requestJson<{ id: string }>("/v1/sessions", {
      body: {
        agent: { type: "agent", id: agentRes.body.id, version: agentRes.body.version },
        environment_id: envRes.body.id,
      },
    });
    expect(sessionRes.status).toBe(201);
    const sessionId = sessionRes.body.id;

    const sendRes = await cp.requestJson(`/v1/sessions/${sessionId}/events`, {
      body: {
        events: [
          {
            type: "user.message",
            content: [{ type: "text", text: "Write replay-artifact.txt, read it back, and verify with bash." }],
          },
        ],
      },
    });
    expect(sendRes.status).toBe(200);

    const events = await cp.waitForSessionIdle(sessionId, { stopReasonType: "end_turn" });

    // Real file must exist in the local-subprocess sandbox workdir.
    const writtenContent = readFileSync(join(cp.sandboxWorkdir, sessionId, "replay-artifact.txt"), "utf8");
    expect(writtenContent).toBe("traffic-replay-sandbox-payload=42\n");

    const toolUses = events.filter((e) => e.type === "agent.tool_use") as Array<{ name?: string; id?: string }>;
    expect(toolUses.map((t) => t.name)).toEqual(["write", "read", "bash"]);

    const toolResults = events.filter((e) => e.type === "agent.tool_result") as Array<{
      tool_use_id?: string;
      is_error?: boolean;
      content?: unknown;
    }>;
    expect(toolResults).toHaveLength(3);
    expect(toolResults.every((r) => r.is_error !== true)).toBe(true);
    expect(JSON.stringify(toolResults)).toContain("traffic-replay-sandbox-payload=42");
    expect(JSON.stringify(toolResults)).toContain("::VERIFIED");

    const assistantMsg = events.find((e) => e.type === "agent.message") as {
      content?: Array<{ text?: string }>;
    };
    expect(assistantMsg?.content?.[0]?.text).toContain("SANDBOX_TOOLS_OK");
    replay.assertAllTurnsConsumed();
  });

  // Category 4: Custom tool pause & resume
  it("4. custom tool pauses session with requires_action and resumes cleanly after user.custom_tool_result", async () => {
    const replay = await setupReplay("custom-tool-pause-resume");
    const cp = await setupControlPlane();

    await cp.registerModelCard({
      modelId: "claude-sonnet-4-5",
      provider: "ant",
      baseUrl: replay.baseUrl,
    });

    const envRes = await cp.requestJson<{ id: string }>("/v1/environments", {
      body: { name: "replay-custom-env", config: { type: "cloud", networking: { type: "unrestricted" } } },
    });
    expect(envRes.status).toBe(201);

    const agentRes = await cp.requestJson<{ id: string; version: number }>("/v1/agents", {
      body: {
        name: "Release Gate Agent",
        model: "claude-sonnet-4-5",
        system: "Always call approve_release before shipping.",
        tools: [
          {
            type: "custom",
            name: "approve_release",
            description: "Request human release approval",
            input_schema: {
              type: "object",
              properties: {
                target: { type: "string" },
                version: { type: "string" },
              },
              required: ["target", "version"],
            },
          },
        ],
      },
    });
    expect(agentRes.status, agentRes.rawText).toBe(201);

    const sessionRes = await cp.requestJson<{ id: string }>("/v1/sessions", {
      body: {
        agent: { type: "agent", id: agentRes.body.id, version: agentRes.body.version },
        environment_id: envRes.body.id,
      },
    });
    expect(sessionRes.status).toBe(201);
    const sessionId = sessionRes.body.id;

    await cp.requestJson(`/v1/sessions/${sessionId}/events`, {
      body: {
        events: [
          {
            type: "user.message",
            content: [{ type: "text", text: "Request approval to ship release 2.4.0 to production." }],
          },
        ],
      },
    });

    // Wait for requires_action pause; Turn 2 must NOT have been consumed yet.
    const pausedEvents = await cp.waitForSessionIdle(sessionId, {
      minIdleCount: 1,
      stopReasonType: "requires_action",
    });
    expect(replay.consumedTurns).toBe(1);

    const customToolUse = pausedEvents.find((e) => e.type === "agent.custom_tool_use") as {
      id: string;
      name: string;
      input: Record<string, unknown>;
    };
    expect(customToolUse).toMatchObject({
      name: "approve_release",
      input: { target: "production", version: "2.4.0" },
    });

    const pauseIdle = pausedEvents.find((e) => e.type === "session.status_idle") as {
      stop_reason?: { type: string; event_ids?: string[] };
    };
    expect(pauseIdle.stop_reason).toEqual({
      type: "requires_action",
      event_ids: [customToolUse.id],
    });

    // Submit user.custom_tool_result to resume Turn 2.
    const resumeRes = await cp.requestJson(`/v1/sessions/${sessionId}/events`, {
      body: {
        events: [
          {
            type: "user.custom_tool_result",
            custom_tool_use_id: customToolUse.id,
            content: [{ type: "text", text: JSON.stringify({ approved: true, ticket: "REL-516" }) }],
          },
        ],
      },
    });
    expect(resumeRes.status, resumeRes.rawText).toBe(200);

    const completedEvents = await cp.waitForSessionIdle(sessionId, {
      minIdleCount: 2,
      stopReasonType: "end_turn",
    });
    const finalMsg = completedEvents.find((e) => e.type === "agent.message") as {
      content?: Array<{ text?: string }>;
    };
    expect(finalMsg?.content?.[0]?.text).toContain("CUSTOM_TOOL_RESUMED_OK");
    expect(finalMsg?.content?.[0]?.text).toContain("REL-516");
    replay.assertAllTurnsConsumed();
  });

  // Category 5: Auth & tenant isolation edges
  it("5. auth & tenant isolation reject unauthenticated, wrong-key, and cross-tenant reads while completing a valid replayed session", async () => {
    const replay = await setupReplay("auth-tenant-isolation");
    const cp = await setupControlPlane({ authDisabled: false });

    const alphaKey = "oma_test_alpha_key_111111";
    const betaKey = "oma_test_beta_key_222222";
    await cp.seedTenantApiKey("tenant_alpha", alphaKey);
    await cp.seedTenantApiKey("tenant_beta", betaKey);

    // Unauthenticated & invalid API keys must fail with 401.
    expect((await cp.requestJson("/v1/agents")).status).toBe(401);
    expect((await cp.requestJson("/v1/sessions")).status).toBe(401);
    expect((await cp.requestJson("/v1/agents", { apiKey: "oma_invalid_key_000" })).status).toBe(401);

    // Tenant Alpha sets up its own model card, environment, agent, and session.
    const card = await cp.registerModelCard({
      modelId: "claude-sonnet-4-5",
      provider: "ant",
      baseUrl: replay.baseUrl,
      tenantApiKey: alphaKey,
    });
    expect(card.status).toBe(201);

    const envRes = await cp.requestJson<{ id: string }>("/v1/environments", {
      apiKey: alphaKey,
      body: { name: "alpha-env", config: { type: "cloud", networking: { type: "unrestricted" } } },
    });
    expect(envRes.status).toBe(201);

    const agentRes = await cp.requestJson<{ id: string; version: number }>("/v1/agents", {
      apiKey: alphaKey,
      body: { name: "Alpha Private Agent", model: "claude-sonnet-4-5", system: "Alpha only." },
    });
    expect(agentRes.status).toBe(201);

    const sessionRes = await cp.requestJson<{ id: string }>("/v1/sessions", {
      apiKey: alphaKey,
      body: {
        agent: { type: "agent", id: agentRes.body.id, version: agentRes.body.version },
        environment_id: envRes.body.id,
      },
    });
    expect(sessionRes.status).toBe(201);
    const alphaSessionId = sessionRes.body.id;

    await cp.requestJson(`/v1/sessions/${alphaSessionId}/events`, {
      apiKey: alphaKey,
      body: {
        events: [
          {
            type: "user.message",
            content: [{ type: "text", text: "Summarize tenant alpha confidential ledger." }],
          },
        ],
      },
    });

    const alphaEvents = await cp.waitForSessionIdle(alphaSessionId, {
      apiKey: alphaKey,
      stopReasonType: "end_turn",
    });
    expect(JSON.stringify(alphaEvents)).toContain("ALPHA_TENANT_ISOLATED_OUTPUT");

    // Tenant Beta must not see or interact with any of Tenant Alpha's resources.
    expect((await cp.requestJson(`/v1/sessions/${alphaSessionId}`, { apiKey: betaKey })).status).toBe(404);
    expect((await cp.requestJson(`/v1/sessions/${alphaSessionId}/events`, { apiKey: betaKey })).status).toBe(404);
    expect((await cp.requestJson(`/v1/sessions/${alphaSessionId}/events/stream`, { apiKey: betaKey })).status).toBe(404);
    expect(
      (
        await cp.requestJson(`/v1/sessions/${alphaSessionId}/events`, {
          apiKey: betaKey,
          body: { events: [{ type: "user.message", content: [{ type: "text", text: "hijack" }] }] },
        })
      ).status,
    ).toBe(404);
    expect((await cp.requestJson(`/v1/agents/${agentRes.body.id}`, { apiKey: betaKey })).status).toBe(404);

    const betaSessionList = await cp.requestJson<{ data: unknown[] }>("/v1/sessions", { apiKey: betaKey });
    expect(betaSessionList.status).toBe(200);
    expect(betaSessionList.body.data).toEqual([]);

    // Tenant Alpha retains full access to its own replayed history.
    const alphaSessionRead = await cp.requestJson<{ id: string }>(`/v1/sessions/${alphaSessionId}`, {
      apiKey: alphaKey,
    });
    expect(alphaSessionRead.status).toBe(200);
    expect(alphaSessionRead.body.id).toBe(alphaSessionId);
    replay.assertAllTurnsConsumed();
  });

  // Category 6a: 429 / 503 retries (both provider-level retryProviderRequest and session-level reschedule)
  it("6a. upstream 429 and 503 responses recover via provider retry-after and session-level rescheduling", async () => {
    const replay = await setupReplay("error-429-retry-recovery");
    const cp = await setupControlPlane();

    await cp.registerModelCard({
      modelId: "claude-sonnet-4-5",
      provider: "ant",
      baseUrl: replay.baseUrl,
    });

    const envRes = await cp.requestJson<{ id: string }>("/v1/environments", {
      body: { name: "replay-retry-env", config: { type: "cloud", networking: { type: "unrestricted" } } },
    });
    expect(envRes.status).toBe(201);

    // Agent A: exercises pi-ai provider-level retryProviderRequest across 429 -> 503 -> 200 SSE.
    const providerRetryAgent = await cp.requestJson<{ id: string; version: number }>("/v1/agents", {
      body: {
        name: "Provider Retry Agent",
        model: {
          id: "claude-sonnet-4-5",
          provider_options: { pi: { maxRetries: 2, maxRetryDelayMs: 500 } },
        },
        system: "Retry transparently.",
      },
    });
    expect(providerRetryAgent.status, providerRetryAgent.rawText).toBe(201);

    const sessionA = await cp.requestJson<{ id: string }>("/v1/sessions", {
      body: {
        agent: { type: "agent", id: providerRetryAgent.body.id, version: providerRetryAgent.body.version },
        environment_id: envRes.body.id,
      },
    });
    expect(sessionA.status).toBe(201);

    await cp.requestJson(`/v1/sessions/${sessionA.body.id}/events`, {
      body: {
        events: [{ type: "user.message", content: [{ type: "text", text: "Retry through rate limits and confirm." }] }],
      },
    });

    const eventsA = await cp.waitForSessionIdle(sessionA.body.id, { stopReasonType: "end_turn" });
    expect(JSON.stringify(eventsA)).toContain("PROVIDER_RETRY_429_503_OK");
    expect(replay.consumedTurns).toBe(3);

    // Agent B: x-should-retry=false bypasses provider retry so Node session runtime performs
    // session.error(retrying) + session.status_rescheduled and succeeds on retry attempt 2.
    const sessionRetryAgent = await cp.requestJson<{ id: string; version: number }>("/v1/agents", {
      body: {
        name: "Session Reschedule Agent",
        model: "claude-sonnet-4-5",
        system: "Recover on session reschedule.",
      },
    });
    expect(sessionRetryAgent.status).toBe(201);

    const sessionB = await cp.requestJson<{ id: string }>("/v1/sessions", {
      body: {
        agent: { type: "agent", id: sessionRetryAgent.body.id, version: sessionRetryAgent.body.version },
        environment_id: envRes.body.id,
      },
    });
    expect(sessionB.status).toBe(201);

    await cp.requestJson(`/v1/sessions/${sessionB.body.id}/events`, {
      body: {
        events: [{ type: "user.message", content: [{ type: "text", text: "Trigger session-level reschedule retry." }] }],
      },
    });

    const eventsB = await cp.waitForSessionIdle(sessionB.body.id, { stopReasonType: "end_turn" });
    expect(eventsB).toContainEqual(
      expect.objectContaining({
        type: "session.error",
        error: expect.objectContaining({ retry_status: { type: "retrying" } }),
      }),
    );
    expect(eventsB.some((e) => e.type === "session.status_rescheduled")).toBe(true);
    expect(JSON.stringify(eventsB)).toContain("SESSION_RESCHEDULE_RECOVERY_OK");
    replay.assertAllTurnsConsumed();
  });

  // Category 6b: Timeout hang retry + mid-stream error recovery with follow-up turn
  it("6b. upstream timeout retries cleanly and a mid-stream error settles to idle so follow-up messages succeed", async () => {
    const replay = await setupReplay("error-timeout-malformed-recovery");
    const cp = await setupControlPlane();

    await cp.registerModelCard({
      modelId: "claude-sonnet-4-5",
      provider: "ant",
      baseUrl: replay.baseUrl,
    });

    const envRes = await cp.requestJson<{ id: string }>("/v1/environments", {
      body: { name: "replay-timeout-env", config: { type: "cloud", networking: { type: "unrestricted" } } },
    });
    expect(envRes.status).toBe(201);

    const agentRes = await cp.requestJson<{ id: string; version: number }>("/v1/agents", {
      body: {
        name: "Timeout & Fault Recovery Agent",
        model: {
          id: "claude-sonnet-4-5",
          provider_options: { pi: { timeoutMs: 250, maxRetries: 1, maxRetryDelayMs: 500 } },
        },
        system: "Recover cleanly from timeouts and stream faults.",
      },
    });
    expect(agentRes.status, agentRes.rawText).toBe(201);

    const sessionRes = await cp.requestJson<{ id: string }>("/v1/sessions", {
      body: {
        agent: { type: "agent", id: agentRes.body.id, version: agentRes.body.version },
        environment_id: envRes.body.id,
      },
    });
    expect(sessionRes.status).toBe(201);
    const sessionId = sessionRes.body.id;

    // Message 1: Turn 1 hangs past 250ms timeout -> retries -> Turn 2 succeeds!
    await cp.requestJson(`/v1/sessions/${sessionId}/events`, {
      body: {
        events: [{ type: "user.message", content: [{ type: "text", text: "Handle timeout and retry cleanly." }] }],
      },
    });
    const afterTimeout = await cp.waitForSessionIdle(sessionId, {
      minIdleCount: 1,
      stopReasonType: "end_turn",
    });
    expect(JSON.stringify(afterTimeout)).toContain("TIMEOUT_RETRY_OK");
    expect(replay.consumedTurns).toBe(2);

    // Message 2: Turn 3 emits partial delta then mid-stream error -> session.error(exhausted) + idle(retries_exhausted).
    await cp.requestJson(`/v1/sessions/${sessionId}/events`, {
      body: {
        events: [{ type: "user.message", content: [{ type: "text", text: "Trigger malformed stream failure." }] }],
      },
    });
    const afterFault = await cp.waitForSessionIdle(sessionId, {
      minIdleCount: 2,
      stopReasonType: "retries_exhausted",
    });
    expect(afterFault).toContainEqual(
      expect.objectContaining({
        type: "session.error",
        error: expect.objectContaining({ retry_status: { type: "exhausted" } }),
      }),
    );
    expect(replay.consumedTurns).toBe(3);

    // Message 3: Follow-up message on the same session recovers cleanly!
    await cp.requestJson(`/v1/sessions/${sessionId}/events`, {
      body: {
        events: [{ type: "user.message", content: [{ type: "text", text: "Confirm session recovered on follow-up." }] }],
      },
    });
    const afterRecovery = await cp.waitForSessionIdle(sessionId, {
      minIdleCount: 3,
      stopReasonType: "end_turn",
    });
    expect(JSON.stringify(afterRecovery)).toContain("FOLLOWUP_AFTER_ERROR_OK");
    replay.assertAllTurnsConsumed();
  });

  // Category 7: Multi-turn conversation & streaming fidelity (thinking blocks + text deltas + context preservation)
  it("7. multi-turn conversation preserves prior context and streams thinking blocks plus multi-chunk text deltas", async () => {
    const replay = await setupReplay("multiturn-thinking-streaming");
    const cp = await setupControlPlane();

    await cp.registerModelCard({
      modelId: "claude-sonnet-4-5",
      provider: "ant",
      baseUrl: replay.baseUrl,
    });

    const envRes = await cp.requestJson<{ id: string }>("/v1/environments", {
      body: { name: "replay-multiturn-env", config: { type: "cloud", networking: { type: "unrestricted" } } },
    });
    expect(envRes.status).toBe(201);

    const agentRes = await cp.requestJson<{ id: string; version: number }>("/v1/agents", {
      body: {
        name: "Multi-Turn Thinking Agent",
        model: "claude-sonnet-4-5",
        system: "Remember facts accurately across turns.",
      },
    });
    expect(agentRes.status).toBe(201);

    const sessionRes = await cp.requestJson<{ id: string }>("/v1/sessions", {
      body: {
        agent: { type: "agent", id: agentRes.body.id, version: agentRes.body.version },
        environment_id: envRes.body.id,
      },
    });
    expect(sessionRes.status).toBe(201);
    const sessionId = sessionRes.body.id;

    // Turn 1: live SSE stream with both agent.message and agent.thinking delta previews.
    const turn1Stream = await collectSseStream(
      `${cp.baseUrl}/v1/sessions/${sessionId}/events/stream?event_deltas[]=agent.message&event_deltas[]=agent.thinking`,
      {
        onConnected: async () => {
          const send = await cp.requestJson(`/v1/sessions/${sessionId}/events`, {
            body: {
              events: [
                {
                  type: "user.message",
                  content: [
                    {
                      type: "text",
                      text: "Remember codeword ORION-7 and explain why traffic replay is deterministic.",
                    },
                  ],
                },
              ],
            },
          });
          expect(send.status).toBe(200);
        },
        stopWhen: (events) =>
          events.some(
            (ev) =>
              ev.event === "session.status_idle" &&
              (ev.data as { stop_reason?: { type?: string } })?.stop_reason?.type === "end_turn",
          ),
      },
    );

    expect(turn1Stream.some((m) => m.event === "agent.thinking")).toBe(true);
    expect(turn1Stream.some((m) => m.event === "agent.message")).toBe(true);
    const thinkingStart = turn1Stream.find(
      (m) =>
        m.event === "event_start" &&
        (m.data as { event?: { type?: string } })?.event?.type === "agent.thinking",
    );
    const messageStart = turn1Stream.find(
      (m) =>
        m.event === "event_start" &&
        (m.data as { event?: { type?: string } })?.event?.type === "agent.message",
    );
    expect(thinkingStart).toBeDefined();
    expect(messageStart).toBeDefined();
    const thinkingEventId = (thinkingStart?.data as { event: { id: string } }).event.id;
    const messageEventId = (messageStart?.data as { event: { id: string } }).event.id;
    expect(thinkingEventId).not.toBe(messageEventId);

    const messageDeltas = turn1Stream.filter(
      (m) =>
        m.event === "event_delta" &&
        (m.data as { event_id?: string })?.event_id === messageEventId &&
        (m.data as { delta?: { type?: string; content?: { type?: string } } })?.delta?.type === "content_delta" &&
        (m.data as { delta?: { content?: { type?: string } } })?.delta?.content?.type === "text",
    );
    expect(messageDeltas.length).toBeGreaterThanOrEqual(2);
    const reconstructedMessage = messageDeltas
      .map((m) => (m.data as { delta: { content: { text: string } } }).delta.content.text)
      .join("");
    expect(reconstructedMessage).toBe(
      "Noted codeword ORION-7. Traffic replay feeds recorded HTTP SSE frames through the real provider client deterministically.",
    );

    const thinkingDeltas = turn1Stream.filter(
      (m) =>
        m.event === "event_delta" &&
        (m.data as { event_id?: string })?.event_id === thinkingEventId,
    );
    const reconstructedThinking = thinkingDeltas
      .map((m) => (m.data as { delta: { content: { text: string } } }).delta.content.text)
      .join("");
    expect(reconstructedThinking).toContain("ORION-7");

    // Turn 2: send follow-up referencing Turn 1; cassette strictly asserts prior turn context is sent.
    const turn2Send = await cp.requestJson(`/v1/sessions/${sessionId}/events`, {
      body: {
        events: [
          {
            type: "user.message",
            content: [{ type: "text", text: "What codeword did I give you earlier?" }],
          },
        ],
      },
    });
    expect(turn2Send.status).toBe(200);

    const allEvents = await cp.waitForSessionIdle(sessionId, {
      minIdleCount: 2,
      stopReasonType: "end_turn",
    });

    const messages = allEvents.filter((e) => e.type === "agent.message") as Array<{
      content?: Array<{ text?: string }>;
    }>;
    expect(messages).toHaveLength(2);
    expect(messages[0]?.content?.[0]?.text).toContain("Noted codeword ORION-7.");
    expect(messages[1]?.content?.[0]?.text).toBe("The codeword from turn 1 is ORION-7.");

    const thinkingEvents = allEvents.filter((e) => e.type === "agent.thinking");
    expect(thinkingEvents).toHaveLength(1);

    const spans = allEvents.filter((e) => e.type === "span.model_request_end");
    expect(spans).toHaveLength(2);
    replay.assertAllTurnsConsumed();
  });

  // Category 8: OpenAI Agents API compatibility lane (/openai/v1/agents/sessions with OpenAI Responses SSE)
  it("8. OpenAI Agents API compatibility lane replays real OpenAI Responses SSE traffic with function calls and SSE streaming", async () => {
    const replay = await setupReplay("openai-agents-sse-compat");
    const cp = await setupControlPlane();

    const card = await cp.registerModelCard({
      modelId: "gpt-4.1",
      provider: "oai",
      baseUrl: replay.openAIBaseUrl,
    });
    expect(card.status).toBe(201);
    expect(card.body.probe).toEqual({ ok: true });
    expect(replay.probeCount).toBe(1);

    const client = new OpenAI({
      apiKey: "test-replay-key",
      baseURL: `${cp.baseUrl}/openai/v1`,
      maxRetries: 0,
    });

    const session = await client.beta.agents.sessions.create({
      agent: {
        model: "gpt-4.1",
        instructions: "Use fetch_weather to answer weather questions.",
        tools: [
          {
            type: "function",
            name: "fetch_weather",
            description: "Fetch weather for a city",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            },
          },
        ],
      },
      environment: { type: "none" },
      input: "Initialize OpenAI compatibility session.",
    });
    expect(session.id).toMatch(/^session_/);

    // Wait for initial session creation turn to complete and settle idle before streaming the tool turn.
    const bootstrapDeadline = Date.now() + 10_000;
    while (Date.now() < bootstrapDeadline) {
      const [current, bootstrapTurns] = await Promise.all([
        client.beta.agents.sessions.retrieve(session.id),
        client.beta.agents.sessions.turns.list(session.id),
      ]);
      if (
        current.status === "idle" &&
        bootstrapTurns.data.length === 1 &&
        bootstrapTurns.data[0]?.status === "completed"
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect((await client.beta.agents.sessions.turns.list(session.id)).data).toEqual([
      expect.objectContaining({ status: "completed" }),
    ]);
    expect((await client.beta.agents.sessions.retrieve(session.id)).status).toBe("idle");

    const handlerCalls: Array<Record<string, unknown>> = [];
    const controller = new AbortController();
    const streamedEvents: AgentSessionEvent[] = [];
    try {
      for await (const event of client.beta.agents.sessions.stream(
        session.id,
        {
          input: "Check the weather in San Francisco.",
          toolHandlers: {
            fetch_weather: async (input) => {
              handlerCalls.push(input);
              return { city: input.city, temperature: "22C", condition: "sunny" };
            },
          },
        },
        { signal: controller.signal },
      )) {
        streamedEvents.push(event);
      }
    } finally {
      controller.abort();
    }

    replay.assertNoErrors();
    expect(handlerCalls, JSON.stringify(streamedEvents)).toEqual([{ city: "San Francisco" }]);
    expect(streamedEvents.some((e) => e.type === "agent.session.turn.created")).toBe(true);
    expect(streamedEvents.some((e) => e.type === "agent.session.turn.completed")).toBe(true);
    expect(streamedEvents.at(-1)?.type).toBe("agent.session.idle");

    const items = (await client.beta.agents.sessions.items.list(session.id, { limit: 100 })).data;
    expect(items).toContainEqual(
      expect.objectContaining({
        type: "function_call",
        name: "fetch_weather",
      }),
    );
    expect(items).toContainEqual(
      expect.objectContaining({
        type: "function_call_output",
      }),
    );
    expect(items).toContainEqual(
      expect.objectContaining({
        type: "message",
        role: "assistant",
        content: [
          expect.objectContaining({
            type: "output_text",
            text: "OPENAI_COMPAT_OK: San Francisco is 22C and sunny.",
          }),
        ],
      }),
    );

    const turns = (await client.beta.agents.sessions.turns.list(session.id)).data;
    expect(turns).toHaveLength(2);
    expect(turns.every((turn) => turn.status === "completed")).toBe(true);
    replay.assertAllTurnsConsumed();
  });
});
