import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadNodeConfig } from "../src/config";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";
import { nodeDefaults } from "../src/components";

const created: NodeControlPlane[] = [];
const dirs: string[] = [];

function testEnv(): Record<string, string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "oma-node-atif-"));
  dirs.push(dir);
  return {
    NODE_ENV: "test",
    AUTH_DISABLED: "1",
    OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    MEMORY_QUEUE: "disabled",
    DATABASE_PATH: join(dir, "oma.db"),
    AUTH_DATABASE_PATH: join(dir, "auth.db"),
    SANDBOX_WORKDIR: join(dir, "sandboxes"),
    MEMORY_BLOB_DIR: join(dir, "memories"),
    FILES_BLOB_DIR: join(dir, "files"),
    SESSION_OUTPUTS_DIR: join(dir, "outputs"),
    ANTHROPIC_API_KEY: "unused",
  };
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((cp) => cp.stop("test")));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startControlPlane(): Promise<NodeControlPlane> {
  const cp = await createNodeControlPlane(await nodeDefaults(loadNodeConfig(testEnv())));
  created.push(cp);
  return cp;
}

const BETA = { "anthropic-beta": "managed-agents-2026-04-01" };
const postJson = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

describe("Node control plane — ATIF v1.6 trajectory routes", () => {
  it("serves ?format=atif on /v1/sessions/:id/trajectory, /v1/oma/sessions/:id/trajectory, and eval trial trajectories", async () => {
    const cp = await startControlPlane();

    // 1. Create Managed Environment + Managed Agent + Managed Session
    const envRes = await cp.fetch(
      new Request(
        "http://cp/v1/environments",
        postJson({ name: "node-atif-env", config: { type: "cloud", networking: { type: "unrestricted" } } }, BETA),
      ),
    );
    expect(envRes.status).toBe(201);
    const environment = (await envRes.json()) as { id: string };

    const agentRes = await cp.fetch(
      new Request(
        "http://cp/v1/agents",
        postJson(
          {
            name: "Node ATIF Agent",
            model: "claude-sonnet-4-6",
            system: "You are running on the Node control plane.",
          },
          BETA,
        ),
      ),
    );
    expect(agentRes.status).toBe(201);
    const agent = (await agentRes.json()) as { id: string };

    const managedSessRes = await cp.fetch(
      new Request(
        "http://cp/v1/sessions",
        postJson({ agent: agent.id, environment_id: environment.id, title: "node managed atif" }, BETA),
      ),
    );
    expect(managedSessRes.status).toBe(201);
    const managedSession = (await managedSessRes.json()) as { id: string };

    // Official Managed Sessions trajectory endpoint (?format=atif, default oma, invalid 400)
    const officialAtifRes = await cp.fetch(
      new Request(`http://cp/v1/sessions/${managedSession.id}/trajectory?format=atif`, { headers: BETA }),
    );
    expect(officialAtifRes.status).toBe(200);
    const officialAtif = (await officialAtifRes.json()) as any;
    expect(officialAtif.schema_version).toBe("ATIF-v1.6");
    expect(officialAtif.session_id).toBe(managedSession.id);
    expect(officialAtif.agent).toMatchObject({
      name: "Node ATIF Agent",
      version: "1",
      model_name: "claude-sonnet-4-6",
    });
    expect(officialAtif.steps).toEqual([
      expect.objectContaining({
        step_id: 1,
        source: "system",
        message: "You are running on the Node control plane.",
      }),
    ]);

    const officialOmaRes = await cp.fetch(
      new Request(`http://cp/v1/sessions/${managedSession.id}/trajectory`, { headers: BETA }),
    );
    expect(officialOmaRes.status).toBe(200);
    expect(((await officialOmaRes.json()) as any).schema_version).toBe("oma.trajectory.v1");

    const officialBad = await cp.fetch(
      new Request(`http://cp/v1/sessions/${managedSession.id}/trajectory?format=bad`, { headers: BETA }),
    );
    expect(officialBad.status).toBe(400);

    // /v1/oma/sessions/:id/trajectory alias resolves the same Managed Session identically
    const aliasAtifRes = await cp.fetch(
      new Request(`http://cp/v1/oma/sessions/${managedSession.id}/trajectory?format=atif`),
    );
    expect(aliasAtifRes.status).toBe(200);
    const aliasAtif = (await aliasAtifRes.json()) as any;
    expect(aliasAtif.schema_version).toBe("ATIF-v1.6");
    expect(aliasAtif.session_id).toBe(managedSession.id);
    expect(aliasAtif.agent).toEqual(officialAtif.agent);
    expect(aliasAtif.steps).toEqual(officialAtif.steps);

    const aliasBad = await cp.fetch(
      new Request(`http://cp/v1/oma/sessions/${managedSession.id}/trajectory?format=invalid`),
    );
    expect(aliasBad.status).toBe(400);

    // 2. Legacy /v1/oma/sessions session also projects to ATIF v1.6
    const legacySessRes = await cp.fetch(
      new Request(
        "http://cp/v1/oma/sessions",
        postJson({ agent: agent.id, environment_id: environment.id }),
      ),
    );
    expect(legacySessRes.status).toBe(201);
    const legacySession = (await legacySessRes.json()) as { id: string };
    const legacyAtifRes = await cp.fetch(
      new Request(`http://cp/v1/oma/sessions/${legacySession.id}/trajectory?format=atif`),
    );
    expect(legacyAtifRes.status).toBe(200);
    expect(((await legacyAtifRes.json()) as any).schema_version).toBe("ATIF-v1.6");

    // 3. Eval trial trajectory endpoint is mounted on Node (400 invalid format, 404 pending trial)
    const runRes = await cp.fetch(
      new Request(
        "http://cp/v1/oma/evals/runs",
        postJson({
          agent_id: agent.id,
          environment_id: environment.id,
          tasks: [{ id: "t1", messages: ["hello"] }],
        }),
      ),
    );
    expect(runRes.status).toBe(200);
    const { run_id } = (await runRes.json()) as { run_id: string };

    const trialBadFormat = await cp.fetch(
      new Request(`http://cp/v1/oma/evals/runs/${run_id}/tasks/t1/trials/0/trajectory?format=nope`),
    );
    expect(trialBadFormat.status).toBe(400);

    const trialPending = await cp.fetch(
      new Request(`http://cp/v1/oma/evals/runs/${run_id}/tasks/t1/trials/0/trajectory?format=atif`),
    );
    expect(trialPending.status).toBe(404);
    expect(((await trialPending.json()) as any).error).toMatch(/no trajectory yet/);
  });
});
