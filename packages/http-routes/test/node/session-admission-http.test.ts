import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
  buildSessionRoutes,
  sessionCreateDecisionToHttpRejection,
} from "../../src";

describe("http-routes session create admission mapping", () => {
  it("maps admitted, invalid_request, rate_limited, payment_required, and custom admission_denied decisions", () => {
    expect(sessionCreateDecisionToHttpRejection({ type: "admitted" })).toBeNull();
    expect(
      sessionCreateDecisionToHttpRejection({
        type: "invalid_request",
        message: "Bad vault config",
      }),
    ).toEqual({
      status: 400,
      body: {
        type: "error",
        error: { type: "invalid_request_error", message: "Bad vault config" },
      },
    });
    expect(
      sessionCreateDecisionToHttpRejection({
        type: "rate_limited",
        message: "Slow down",
      }),
    ).toEqual({ status: 429, body: { error: "Slow down" } });
    expect(
      sessionCreateDecisionToHttpRejection({
        type: "admission_denied",
        status: 402,
        message: "Workspace quota reached",
        body: {
          type: "error",
          error: { type: "workspace_quota_exceeded", message: "Workspace quota reached" },
          custom_hint: "adjust OMA_WORKSPACE_QUOTA",
        },
      }),
    ).toEqual({
      status: 402,
      body: {
        type: "error",
        error: { type: "workspace_quota_exceeded", message: "Workspace quota reached" },
        custom_hint: "adjust OMA_WORKSPACE_QUOTA",
      },
    });
    // Out-of-range statuses fall back to 429
    expect(
      sessionCreateDecisionToHttpRejection({
        type: "admission_denied",
        status: 200,
        body: { error: "bad status" },
      }),
    ).toMatchObject({ status: 429 });
  });

  it("short-circuits POST /sessions with the configured status and body from preCreateGate", async () => {
    const app = new Hono<{ Variables: { tenant_id: string } }>();
    app.use("*", async (c, next) => {
      c.set("tenant_id", "ws_1");
      await next();
    });
    app.route(
      "/sessions",
      buildSessionRoutes({
        services: {
          agents: {
            findCurrent: async () => ({
              id: "agent_1",
              archivedAt: null,
              createdAt: "2026-11-15T00:00:00.000Z",
              description: null,
              mcpServers: [],
              metadata: {},
              model: { id: "claude-sonnet-4-6" },
              multiagent: null,
              name: "Agent",
              skills: [],
              system: null,
              tools: [],
              updatedAt: "2026-11-15T00:00:00.000Z",
              version: 1,
            }),
          },
          sessions: { create: async () => { throw new Error("should not persist"); } },
        } as never,
        router: {} as never,
        lifecycle: {
          preCreateGate: async () =>
            sessionCreateDecisionToHttpRejection({
              type: "admission_denied",
              status: 429,
              message: "Workspace unit cap reached",
              body: {
                type: "error",
                error: { type: "workspace_quota_exceeded", message: "Workspace unit cap reached" },
                unit: "sandbox_active_seconds",
              },
            }),
        },
      }),
    );

    const response = await app.request("/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "agent_1", environment_id: "env_1" }),
    });
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      type: "error",
      error: { type: "workspace_quota_exceeded", message: "Workspace unit cap reached" },
      unit: "sandbox_active_seconds",
    });
  });
});
