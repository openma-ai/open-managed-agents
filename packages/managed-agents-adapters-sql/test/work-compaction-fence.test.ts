import { URL } from "node:url";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import { createBetterSqlite3SqlClient, type SqlClient } from "../../sql-client/src/index";
import { CfD1SqlClient } from "../../sql-client/src/adapters/cf-d1";
import { SessionRuntimeProjectionApplicationService } from "../../managed-agents-application/src/session-execution/application";
import { ingestEnvironmentWorkRuntimeEvents } from "../../managed-agents-adapters-runtime/src/environment-work-runtime-ingress";
import { SqlWorkInputs } from "../src/work-inputs";
import { SqlSessionRuntimeProjectionPersistence } from "../src/session-runtime-projection-sql-persistence";

const closes: Array<() => Promise<unknown>> = [];
afterAll(async () => {
  for (const close of closes) await close();
});

const claim = {
  workspaceId: "ws",
  environmentId: "env",
  sessionId: "s",
  workId: "w",
  generation: 2,
  holder: "holder",
};
const now = "2026-11-10T00:00:00.000Z";

async function fixture(d1 = false) {
  let sql: SqlClient;
  if (d1) {
    const require = createRequire(import.meta.url);
    const { Miniflare, convertV4MiniflareOptions } = createRequire(
      require.resolve("wrangler/package.json"),
    )("miniflare");
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: "export default { fetch() { return new Response('ok'); } }",
        compatibilityDate: "2026-11-01",
        d1Databases: ["DB"],
      }),
    );
    closes.push(() => mf.dispose());
    sql = new CfD1SqlClient(await mf.getD1Database("DB"));
  } else {
    sql = await createBetterSqlite3SqlClient(":memory:");
  }

  await sql.exec(`
    CREATE TABLE managed_sessions(workspace_id TEXT,id TEXT,document TEXT,revision INTEGER,created_at INTEGER,updated_at INTEGER,archived_at INTEGER,environment_id TEXT,agent_id TEXT,agent_version INTEGER,deployment_id TEXT,status TEXT,PRIMARY KEY(workspace_id,id));
    CREATE TABLE managed_session_threads(workspace_id TEXT,session_id TEXT,id TEXT,document TEXT,updated_at INTEGER,PRIMARY KEY(workspace_id,session_id,id));
    CREATE TABLE managed_environment_work(workspace_id TEXT,environment_id TEXT,id TEXT,session_id TEXT,state TEXT,claim_generation INTEGER,claim_at INTEGER,heartbeat_ttl_seconds INTEGER,revision INTEGER,document TEXT,claim_worker_id TEXT,created_at INTEGER,PRIMARY KEY(workspace_id,id));
    CREATE TABLE managed_session_events(workspace_id TEXT,session_id TEXT,thread_id TEXT,id TEXT,type TEXT,document TEXT,processed_at INTEGER,PRIMARY KEY(workspace_id,session_id,id));
    CREATE TABLE managed_session_initial_events(workspace_id TEXT,session_id TEXT,sequence INTEGER,document TEXT,PRIMARY KEY(workspace_id,session_id,sequence));
  `);
  for (const stmt of (
    await readFile(new URL("../../../apps/main-node/migrations-sqlite/0034_work_inputs.sql", import.meta.url), "utf8")
  ).split("--> statement-breakpoint")) {
    await sql.prepare(stmt).run();
  }

  const session = {
    id: "s",
    agent: { id: "agent", version: 1, name: "Agent" },
    environmentId: "env",
    deploymentId: null,
    status: "running",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    budget: null,
    usage: {},
    outcomeEvaluations: [],
  };
  await sql
    .prepare("INSERT INTO managed_sessions VALUES('ws','s',?,1,0,0,NULL,'env','agent',1,NULL,'running')")
    .bind(JSON.stringify(session))
    .run();
  await sql
    .prepare("INSERT INTO managed_environment_work VALUES('ws','env','w','s','active',2,?,90,1,'{}','holder',0)")
    .bind(Date.now())
    .run();

  const revision = async () =>
    (await sql.prepare("SELECT revision FROM managed_sessions WHERE id='s'").first<{ revision: number }>())!.revision;
  const read = async (id: string) =>
    (await sql.prepare("SELECT document FROM managed_session_events WHERE id=?").bind(id).first<{ document: string }>())?.document ?? null;
  const appendEvent = async (event: Record<string, unknown>, threadId: string | null = null) => {
    const rev = (await revision()) + 1;
    const raw = JSON.stringify({
      ...event,
      ...(threadId ? { sessionThreadId: threadId } : {}),
      source_position: { revision: rev, index: 0, execution_id: `exec-${String(event.id)}` },
    });
    await sql
      .prepare("INSERT INTO managed_session_events VALUES('ws','s',?,?,?,?,0)")
      .bind(threadId, event.id, event.type, raw)
      .run();
    await sql.prepare("UPDATE managed_sessions SET revision=? WHERE id='s'").bind(rev).run();
    return { revision: rev, document: raw };
  };

  // Seed initial bootstrap user.message at (1,0), agent reply at (2,0), and current root at (3,0)
  const bootstrapDoc = JSON.stringify({
    id: "bootstrap_s:0",
    type: "user.message",
    content: [{ type: "text", text: "turn 1" }],
    processedAt: now,
    source_position: { revision: 1, index: 0, consumed_by_execution_id: "bootstrap_s:0" },
  });
  await sql
    .prepare("INSERT INTO managed_session_initial_events VALUES('ws','s',0,?)")
    .bind(bootstrapDoc)
    .run();
  await appendEvent({
    id: "agent_1",
    type: "agent.message",
    content: [{ type: "text", text: "reply 1" }],
    processedAt: now,
  });
  const inputs = new SqlWorkInputs(sql, { sourcePositionsValidated: true });
  const rootInsert = await appendEvent({
    id: "root_2",
    type: "user.message",
    content: [{ type: "text", text: "turn 2" }],
    processedAt: null,
  });
  expect(
    await inputs.consume({
      claim,
      inputId: "root_2",
      turnId: "exec-root_2",
      expectedDocument: rootInsert.document,
      boundary: "before_dispatch",
    }),
  ).toMatchObject({ type: "consumed" });
  const root = {
    inputId: "root_2",
    turnId: "exec-root_2",
    expectedDocument: (await read("root_2"))!,
  };

  const projection = new SessionRuntimeProjectionApplicationService({
    workspaceId: "ws",
    persistence: new SqlSessionRuntimeProjectionPersistence(sql),
  });
  const sendCompaction = (
    id: string,
    coverageOverrides: Record<string, unknown> = {},
    eventOverrides: Record<string, unknown> = {},
  ) =>
    ingestEnvironmentWorkRuntimeEvents({
      claim,
      sessionId: "s",
      body: {
        root,
        events: [
          {
            id,
            type: "agent.thread_context_compacted",
            session_thread_id: "sthr_primary",
            summary: [{ type: "text", text: "Compacted turn 1 summary." }],
            original_message_count: 2,
            compacted_message_count: 1,
            pre_tokens: 900,
            trigger: "auto",
            processed_at: now,
            coverage: {
              session_thread_id: "sthr_primary",
              from_revision: 1,
              from_index: 0,
              through_revision: 2,
              through_index: 0,
              through_event_id: "agent_1",
              snapshot_revision: 3,
              snapshot_index: 0,
              ...coverageOverrides,
            },
            ...eventOverrides,
          },
        ],
      },
      projection,
      publish: async () => {},
    });

  return { sql, revision, read, appendEvent, root, sendCompaction };
}

describe("SQL compaction coverage fencing authority (SQLite & Cloudflare D1)", () => {
  for (const d1 of [false, true]) {
    const label = d1 ? "D1" : "SQLite";

    it(`${label}: persists valid compaction covering bootstrap..agent_1 even after benign metering usage, and rejects duplicate/regressive compaction`, async () => {
      const f = await fixture(d1);
      // Benign usage metering written after snapshot (3,0) while compaction summarized via gateway
      await f.appendEvent({
        id: "usage_compaction",
        type: "session.usage",
        usage: { input_tokens: 400, output_tokens: 80 },
        processedAt: now,
      });

      const recorded = await f.sendCompaction("comp_ok");
      expect(recorded).toEqual({ type: "recorded", eventIds: ["comp_ok"] });

      const stored = JSON.parse((await f.read("comp_ok"))!);
      expect(stored.coverage).toEqual({
        sessionThreadId: "sthr_primary",
        fromRevision: 1,
        fromIndex: 0,
        throughRevision: 2,
        throughIndex: 0,
        throughEventId: "agent_1",
        snapshotRevision: 3,
        snapshotIndex: 0,
      });

      // Duplicate/regressive compaction covering the same or older frontier fails closed
      const regressive = await f.sendCompaction("comp_dup");
      expect(regressive).toEqual({ type: "stale_claim", reason: "compaction_stale_coverage" });
      expect(await f.read("comp_dup")).toBeNull();
    });

    it(`${label}: blocks compaction publication on concurrent user input, interrupt, or lost claim generation with zero rows written`, async () => {
      // 1. Concurrent user.message after snapshot
      const fInput = await fixture(d1);
      await fInput.appendEvent({
        id: "concurrent_u3",
        type: "user.message",
        content: [{ type: "text", text: "new message during compaction" }],
        processedAt: null,
      });
      expect(await fInput.sendCompaction("comp_concurrent")).toEqual({
        type: "stale_claim",
        reason: "compaction_concurrent_input",
      });
      expect(await fInput.read("comp_concurrent")).toBeNull();

      // 2. Concurrent user.interrupt after snapshot
      const fInterrupt = await fixture(d1);
      await fInterrupt.appendEvent({
        id: "interrupt_1",
        type: "user.interrupt",
        processedAt: now,
      });
      expect(await fInterrupt.sendCompaction("comp_interrupted")).toEqual({
        type: "stale_claim",
        reason: "compaction_interrupted",
      });
      expect(await fInterrupt.read("comp_interrupted")).toBeNull();

      // 3. Lost Work claim generation
      const fClaim = await fixture(d1);
      await fClaim.sql.prepare("UPDATE managed_environment_work SET claim_generation = 3 WHERE id = 'w'").run();
      const claimResult = await fClaim.sendCompaction("comp_lost_claim");
      expect(claimResult.type).toBe("stale_claim");
      expect(await fClaim.read("comp_lost_claim")).toBeNull();

      // 4. Stale / nonexistent through_event_id
      const fBadTarget = await fixture(d1);
      expect(await fBadTarget.sendCompaction("comp_bad_target", { through_event_id: "missing_evt" })).toEqual({
        type: "stale_claim",
        reason: "compaction_stale_coverage",
      });
      expect(await fBadTarget.read("comp_bad_target")).toBeNull();

      // 5. Invalid/missing source_position row fails closed before committing compaction
      const fInvalidPos = await fixture(d1);
      await fInvalidPos.sql
        .prepare("INSERT INTO managed_session_events VALUES('ws','s',NULL,'bad_pos','user.message',?,0)")
        .bind(JSON.stringify({ id: "bad_pos", type: "user.message", content: [{ type: "text", text: "unpositioned" }], processedAt: null }))
        .run();
      expect(await fInvalidPos.sendCompaction("comp_invalid_pos")).toEqual({
        type: "stale_claim",
        reason: "compaction_stale_coverage",
      });
      expect(await fInvalidPos.read("comp_invalid_pos")).toBeNull();
    });
  }

  it("emits dialect-specific source_position predicates for postgres and mysql", async () => {
    for (const [dialect, expectedFragment] of [
      ["postgres", "(document::jsonb)"],
      ["mysql", "work_input_revision"],
    ] as const) {
      const queries: string[] = [];
      const mockSql: SqlClient = {
        prepare(query: string) {
          queries.push(query);
          return {
            bind(...bindings: unknown[]) {
              return {
                async first() {
                  if (query.includes("FROM managed_sessions")) {
                    return { document: JSON.stringify({ id: "s", agent: { id: "a", version: 1, name: "A" }, environmentId: "env", deploymentId: null, status: "running", createdAt: now, updatedAt: now, archivedAt: null, budget: null, usage: {}, outcomeEvaluations: [] }), revision: 3 };
                  }
                  if (query.includes("FROM managed_environment_work")) return { active: 1 };
                  if (query.includes("WHERE workspace_id = ? AND session_id = ? AND id = ?") && bindings[2] === "agent_1") {
                    return { document: JSON.stringify({ id: "agent_1", type: "agent.message", content: [{ type: "text", text: "ok" }], processedAt: now, source_position: { revision: 2, index: 0 } }) };
                  }
                  return null;
                },
                async all() {
                  if (query.includes("AND type = 'agent.thread_context_compacted'")) return { results: [] };
                  if (query.includes(expectedFragment)) {
                    return {
                      results: [
                        { document: JSON.stringify({ id: "interrupt_x", type: "user.interrupt", processedAt: now, source_position: { revision: 4, index: 0 } }) },
                      ],
                    };
                  }
                  return { results: [] };
                },
                async run() { return { meta: { changes: 0 } }; },
              };
            },
          } as ReturnType<SqlClient["prepare"]>;
        },
        async exec() {},
        async batch() { return []; },
      };

      const persistence = new SqlSessionRuntimeProjectionPersistence(mockSql, { dialect });
      const result = await persistence.project({
        workspaceId: "ws",
        sessionId: "s",
        expectedRevision: 4,
        environmentWorkFence: claim,
        workRootDialect: dialect,
        next: { id: "s", agent: { id: "a", version: 1, name: "A" }, environmentId: "env", deploymentId: null, status: "running", createdAt: now, updatedAt: now, archivedAt: null, budget: null, usage: {}, outcomeEvaluations: [] } as never,
        events: [
          {
            id: "comp_dialect",
            type: "agent.thread_context_compacted",
            sessionThreadId: "sthr_primary",
            summary: [{ type: "text", text: "Summary" }],
            processedAt: now,
            coverage: {
              sessionThreadId: "sthr_primary",
              fromRevision: 2,
              fromIndex: 0,
              throughRevision: 2,
              throughIndex: 0,
              throughEventId: "agent_1",
              snapshotRevision: 3,
              snapshotIndex: 0,
            },
          },
        ],
      });
      expect(result).toEqual({ type: "execution_fence_lost", reason: "compaction_interrupted" });
      expect(queries.some((q) => q.includes(expectedFragment))).toBe(true);
    }
  });
});
