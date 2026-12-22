import Anthropic from "@anthropic-ai/sdk";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  buildEnvironmentRoutes,
  type EnvironmentsApplicationPort,
} from "../src/index";
import { makeEnvironmentsPort } from "./environment-fixtures";

const BETA = "managed-agents-2026-04-01";

const environmentView = (openma?: { env?: Record<string, string>; sandboxImage?: string }) => ({
  id: "env_plain_01",
  archivedAt: null,
  config: {
    type: "cloud" as const,
    networking: { type: "unrestricted" as const },
    packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
  },
  createdAt: "2026-11-10T08:00:00.000Z",
  description: null,
  metadata: {},
  name: "plain-env",
  updatedAt: "2026-11-10T08:00:00.000Z",
  ...(openma !== undefined && { openma }),
});

function api(port: EnvironmentsApplicationPort) {
  const app = new Hono();
  app.route("/v1/environments", buildEnvironmentRoutes(port));
  return app;
}

function post(app: Hono, path: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-beta": BETA },
    body: JSON.stringify(body),
  });
}

describe("Managed Agents API — Environment _oma.env (CMA-compatible)", () => {
  it("accepts plain _oma.env on create/update, returns it under _oma, and clears with null", async () => {
    const calls: unknown[] = [];
    const app = api(makeEnvironmentsPort({
      createEnvironment: async (command) => {
        calls.push(command);
        return {
          type: "created",
          environment: environmentView({ env: { APP_ENV: "staging", LOG_LEVEL: "debug" } }),
        };
      },
      updateEnvironment: async (command) => {
        calls.push(command);
        return {
          type: "updated",
          environment: command.openma?.env === null ? environmentView() : environmentView({ env: { APP_ENV: "prod" } }),
        };
      },
    }));

    const created = await post(app, "/v1/environments", {
      name: "plain-env",
      config: { type: "cloud" },
      _oma: { env: { APP_ENV: "staging", LOG_LEVEL: "debug" } },
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      id: "env_plain_01",
      type: "environment",
      _oma: { env: { APP_ENV: "staging", LOG_LEVEL: "debug" } },
    });

    const updated = await post(app, "/v1/environments/env_plain_01", {
      _oma: { env: { APP_ENV: "prod" } },
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ _oma: { env: { APP_ENV: "prod" } } });

    const cleared = await post(app, "/v1/environments/env_plain_01", {
      _oma: { env: null },
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).not.toHaveProperty("_oma");

    expect(calls).toEqual([
      { name: "plain-env", config: { type: "cloud" }, openma: { env: { APP_ENV: "staging", LOG_LEVEL: "debug" } } },
      { environmentId: "env_plain_01", openma: { env: { APP_ENV: "prod" } } },
      { environmentId: "env_plain_01", openma: { env: null } },
    ]);
  });

  it("keeps official CMA Environment.config untouched by rejecting config.env", async () => {
    const app = api(makeEnvironmentsPort({}));
    const response = await post(app, "/v1/environments", {
      name: "bad-cma-fork",
      config: { type: "cloud", env: { APP_ENV: "staging" } },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });
  });

  it("rejects non-string values inside _oma.env", async () => {
    const app = api(makeEnvironmentsPort({}));
    const response = await post(app, "/v1/environments", {
      name: "bad-env-value",
      _oma: { env: { COUNT: 42 } },
    });
    expect(response.status).toBe(400);
  });

  it("remains fully compatible with the official Anthropic SDK", async () => {
    const app = api(makeEnvironmentsPort({
      createEnvironment: async () => ({ type: "created", environment: environmentView() }),
      retrieveEnvironment: async () => ({
        type: "found",
        environment: environmentView({ env: { APP_ENV: "production" } }),
      }),
    }));
    const client = new Anthropic({
      apiKey: "test-key",
      baseURL: "http://openma.test",
      maxRetries: 0,
      fetch: async (input, init) => app.fetch(
        input instanceof Request ? new Request(input, init) : new Request(input.toString(), init),
      ),
    });

    const created = await client.beta.environments.create({ name: "plain-env", config: { type: "cloud" } });
    expect(Object.keys(created).sort()).toEqual([
      "archived_at", "config", "created_at", "description", "id", "metadata", "name", "type", "updated_at",
    ]);

    const retrieved = await client.beta.environments.retrieve("env_plain_01");
    expect(retrieved).toMatchObject({ id: "env_plain_01", _oma: { env: { APP_ENV: "production" } } });
  });
});
