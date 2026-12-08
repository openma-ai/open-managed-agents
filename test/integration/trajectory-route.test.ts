// @ts-nocheck
import { env, exports } from "cloudflare:workers";
import { describe, it, expect, beforeAll } from "vitest";
import { ensureModelCards } from "./_model-cards";
import { waitForSessionExecution } from "./_session-execution";
import { registerTestHarnesses } from "../harnesses";
import { toAnthropicMessages } from "@open-managed-agents/shared";

beforeAll(() => ensureModelCards(["claude-sonnet-4-6"]));

registerTestHarnesses();

const HEADERS = {
  "x-api-key": "test-key",
  "Content-Type": "application/json",
};

function api(path: string, init?: RequestInit) {
  return exports.default.fetch(new Request(`http://localhost${path}`, init));
}

async function setup() {
  const agentRes = await api("/v1/agents", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      name: "Trajectory Test Agent",
      model: "claude-sonnet-4-6",
      system: "you are helpful",
      tools: [{ type: "agent_toolset_20260401" }],
      _oma: { harness: "trajectory-test" },
    }),
  });
  const agent = (await agentRes.json()) as any;

  const envRes = await api("/v1/oma/environments", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ name: "test-env", config: { type: "cloud" } }),
  });
  const environment = (await envRes.json()) as any;

  const sessRes = await api("/v1/oma/sessions", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ agent: agent.id, environment_id: environment.id, title: "trajectory test" }),
  });
  const session = (await sessRes.json()) as any;

  return { agent, environment, session };
}

async function postMessageAndWait(sessionId: string, text: string): Promise<void> {
  const inputId = `sevt_${crypto.randomUUID()}`;
  await api(`/v1/oma/sessions/${sessionId}/events`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      events: [{ id: inputId, type: "user.message", content: [{ type: "text", text }] }],
    }),
  });
  await waitForSessionExecution(sessionId, [inputId]);
}

async function getTrajectory(sessionId: string): Promise<Response> {
  return api(`/v1/oma/sessions/${sessionId}/trajectory`, { headers: HEADERS });
}

describe("GET /v1/oma/sessions/:id/trajectory", () => {
  it("returns 404 for unknown session", async () => {
    const res = await api("/v1/oma/sessions/sess-ghost/trajectory", { headers: HEADERS });
    expect(res.status).toBe(404);
  });

  it("requires auth", async () => {
    const res = await api("/v1/oma/sessions/sess-x/trajectory");
    expect(res.status).toBe(401);
  });

  it("returns a v1 envelope after a real session run", async () => {
    const { session } = await setup();
    await postMessageAndWait(session.id, "hi");

    const res = await getTrajectory(session.id);
    expect(res.status).toBe(200);
    const t = (await res.json()) as any;

    expect(t.schema_version).toBe("oma.trajectory.v1");
    expect(t.session_id).toBe(session.id);
    expect(t.trajectory_id).toMatch(/^tr-/);
    expect(t.agent_config?.id).toMatch(/^agent_/);
    expect(t.environment_config?.id).toMatch(/^env-/);
    expect(Array.isArray(t.events)).toBe(true);
    expect(t.events.length).toBeGreaterThan(0);
    expect(t.summary).toBeDefined();
    expect(t.summary.num_events).toBe(t.events.length);
  });

  it("counts tool_use, tool_result, and turn correctly in summary", async () => {
    const { session } = await setup();
    await postMessageAndWait(session.id, "go");

    const res = await getTrajectory(session.id);
    const t = (await res.json()) as any;

    // TrajectoryHarness emits exactly: tool_use, tool_result, agent.message
    expect(t.summary.num_tool_calls).toBeGreaterThanOrEqual(1);
    expect(t.summary.num_turns).toBeGreaterThanOrEqual(1);
    expect(t.summary.num_tool_errors).toBe(0);
  });

  it("snapshots agent_config and environment_config at session create", async () => {
    const { agent, environment, session } = await setup();
    await postMessageAndWait(session.id, "snap");

    const res = await getTrajectory(session.id);
    const t = (await res.json()) as any;

    expect(t.agent_config.id).toBe(agent.id);
    expect(t.agent_config.name).toBe("Trajectory Test Agent");
    expect(t.environment_config.id).toBe(environment.id);
  });

  it("anthropic-messages projection round-trips a real trajectory", async () => {
    const { session } = await setup();
    await postMessageAndWait(session.id, "project me");

    const res = await getTrajectory(session.id);
    const t = (await res.json()) as any;
    const messages = toAnthropicMessages(t);

    // We expect at least: user msg → assistant (tool_use) → user (tool_result) → assistant (text)
    expect(messages.length).toBeGreaterThanOrEqual(2);
    expect(messages[0].role).toBe("user");

    // Find the assistant turn with tool_use
    const toolUseMsg = messages.find(
      (m) => m.role === "assistant" && (m.content as any[]).some((b) => b.type === "tool_use")
    );
    expect(toolUseMsg).toBeDefined();

    // Find the user turn with tool_result
    const toolResultMsg = messages.find(
      (m) => m.role === "user" && (m.content as any[]).some((b) => b.type === "tool_result")
    );
    expect(toolResultMsg).toBeDefined();
  });

  it("derives outcome from terminal event", async () => {
    const { session } = await setup();
    await postMessageAndWait(session.id, "outcome check");

    const res = await getTrajectory(session.id);
    const t = (await res.json()) as any;

    // Test harness emits messages then status_idle is set by runtime — outcome should be success
    expect(["success", "running"]).toContain(t.outcome);
  });

  it("supports ?format=atif, ?format=oma, ?format=anthropic_messages and rejects unknown formats", async () => {
    const { session } = await setup();
    await postMessageAndWait(session.id, "atif check");

    const atifRes = await api(`/v1/oma/sessions/${session.id}/trajectory?format=atif`, {
      headers: HEADERS,
    });
    expect(atifRes.status).toBe(200);
    const atif = (await atifRes.json()) as any;
    expect(atif.schema_version).toBe("ATIF-v1.6");
    expect(atif.session_id).toBe(session.id);
    expect(atif.agent).toMatchObject({
      name: "Trajectory Test Agent",
      model_name: "claude-sonnet-4-6",
    });
    expect(Array.isArray(atif.steps)).toBe(true);
    expect(atif.steps.length).toBeGreaterThanOrEqual(3);
    expect(atif.steps.map((s: any) => s.step_id)).toEqual(
      atif.steps.map((_: any, i: number) => i + 1),
    );
    const toolStep = atif.steps.find(
      (s: any) => s.source === "agent" && Array.isArray(s.tool_calls) && s.tool_calls.length > 0,
    );
    expect(toolStep).toBeDefined();
    expect(toolStep.observation?.results?.length).toBeGreaterThanOrEqual(1);
    expect(toolStep.observation.results[0].source_call_id).toBe(
      toolStep.tool_calls[0].tool_call_id,
    );
    expect(atif.final_metrics?.total_steps).toBe(atif.steps.length);

    const omaRes = await api(`/v1/oma/sessions/${session.id}/trajectory?format=oma`, {
      headers: HEADERS,
    });
    expect(omaRes.status).toBe(200);
    expect(((await omaRes.json()) as any).schema_version).toBe("oma.trajectory.v1");

    const msgsRes = await api(
      `/v1/oma/sessions/${session.id}/trajectory?format=anthropic_messages`,
      { headers: HEADERS },
    );
    expect(msgsRes.status).toBe(200);
    expect(Array.isArray(await msgsRes.json())).toBe(true);

    const badRes = await api(`/v1/oma/sessions/${session.id}/trajectory?format=xml`, {
      headers: HEADERS,
    });
    expect(badRes.status).toBe(400);

    const emptyRes = await api(`/v1/oma/sessions/${session.id}/trajectory?format=`, {
      headers: HEADERS,
    });
    expect(emptyRes.status).toBe(400);
  });

  it("exposes identical ATIF v1.6 trajectory on both /v1/sessions/:id/trajectory and /v1/oma/sessions/:id/trajectory for Managed Sessions", async () => {
    const betaHeaders = {
      ...HEADERS,
      "anthropic-beta": "managed-agents-2026-04-01",
    };

    const agentRes = await api("/v1/agents", {
      method: "POST",
      headers: betaHeaders,
      body: JSON.stringify({
        name: "Managed ATIF Agent",
        model: "claude-sonnet-4-6",
        system: "You are a managed ATIF agent.",
        tools: [{ type: "agent_toolset_20260401" }],
        _oma: { harness: "trajectory-test" },
      }),
    });
    expect(agentRes.status).toBe(201);
    const agent = (await agentRes.json()) as any;

    const envRes = await api("/v1/environments", {
      method: "POST",
      headers: betaHeaders,
      body: JSON.stringify({
        name: "managed-atif-env",
        config: { type: "cloud", networking: { type: "unrestricted" } },
      }),
    });
    expect(envRes.status).toBe(201);
    const environment = (await envRes.json()) as any;

    const sessRes = await api("/v1/sessions", {
      method: "POST",
      headers: betaHeaders,
      body: JSON.stringify({
        agent: agent.id,
        environment_id: environment.id,
        title: "managed atif session",
      }),
    });
    expect(sessRes.status).toBe(201);
    const session = (await sessRes.json()) as any;

    const sendRes = await api(`/v1/sessions/${session.id}/events`, {
      method: "POST",
      headers: betaHeaders,
      body: JSON.stringify({
        events: [{ type: "user.message", content: [{ type: "text", text: "hello managed atif" }] }],
      }),
    });
    expect(sendRes.status).toBe(200);
    const sentBody = (await sendRes.json()) as any;
    const sentId = sentBody.data?.[0]?.id;
    expect(sentId).toBeTruthy();

    // Poll official Managed Sessions events API until the turn settles to session.status_idle
    const deadline = Date.now() + 15_000;
    let settled = false;
    while (Date.now() < deadline) {
      const evRes = await api(`/v1/sessions/${session.id}/events?limit=100&order=asc`, {
        headers: betaHeaders,
      });
      const evBody = (await evRes.json()) as { data?: Array<{ id?: string; type?: string }> };
      const list = evBody.data ?? [];
      const userIdx = list.findIndex((e) => e.id === sentId);
      if (userIdx >= 0 && list.slice(userIdx + 1).some((e) => e.type === "session.status_idle")) {
        settled = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(settled).toBe(true);

    const officialRes = await api(`/v1/sessions/${session.id}/trajectory?format=atif`, {
      headers: betaHeaders,
    });
    expect(officialRes.status).toBe(200);
    const officialAtif = (await officialRes.json()) as any;

    const aliasRes = await api(`/v1/oma/sessions/${session.id}/trajectory?format=atif`, {
      headers: HEADERS,
    });
    expect(aliasRes.status).toBe(200);
    const aliasAtif = (await aliasRes.json()) as any;

    expect(officialAtif.schema_version).toBe("ATIF-v1.6");
    expect(officialAtif.session_id).toBe(session.id);
    expect(officialAtif.agent.name).toBe("Managed ATIF Agent");
    expect(officialAtif.steps.some((s: any) => s.source === "user" && s.message === "hello managed atif")).toBe(true);
    expect(officialAtif.steps.some((s: any) => s.source === "agent" && Array.isArray(s.tool_calls))).toBe(true);
    // Both routes return the exact same ATIF structure (ignoring freshly generated oma_trajectory_id)
    expect(aliasAtif.schema_version).toBe(officialAtif.schema_version);
    expect(aliasAtif.session_id).toBe(officialAtif.session_id);
    expect(aliasAtif.agent).toEqual(officialAtif.agent);
    expect(aliasAtif.steps).toEqual(officialAtif.steps);
    expect(aliasAtif.final_metrics).toEqual(officialAtif.final_metrics);

    const badOfficial = await api(`/v1/sessions/${session.id}/trajectory?format=bogus`, {
      headers: betaHeaders,
    });
    expect(badOfficial.status).toBe(400);
  });
});
