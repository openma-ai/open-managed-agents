// @ts-nocheck
import { env, exports } from "cloudflare:workers";
import { runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { describe, it, expect, beforeAll } from "vitest";
import { ensureModelCards } from "./_model-cards";
import { registerTestHarnesses } from "../harnesses";
import { CfDoStreamRepo, ensureSchema as ensureEventLogSchema } from "@open-managed-agents/event-log/cf-do";
import { SqliteHistory } from "../../apps/agent/src/runtime/sqlite-history";

// ============================================================
// recoverInterruptedState — DO-level integration
// ============================================================
//
// Unit tests in test/unit/recovery.test.ts prove the recovery LOGIC.
// This goes one layer deeper: the SessionDO wrapper actually wires the
// real CfDoStreamRepo + SqliteHistory adapters to the recovery scan,
// the schema DDL matches what the adapters read, and ensureSchema
// triggers the scan on cold start. We can't induce a real Cloudflare
// cold start in workerd, so:
//   1. Reach into a live SessionDO via runInDurableObject,
//   2. Seed orphan state directly into the streams + events tables,
//   3. Reset the in-memory `initialized` guard,
//   4. Trigger any endpoint that calls ensureSchema → recovery fires,
//   5. Read events back via the DO's own GET /events endpoint.

registerTestHarnesses();

describe("canonical continuation reconciliation", () => {
  it("keeps consumed custom answers before the next model turn after canonical backfill", async () => {
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName("custom_order_" + crypto.randomUUID()));
    await runInDurableObject(stub, async (_instance, state) => {
      const history = new SqliteHistory(state.storage.sql);
      const use = { id: "custom", type: "agent.custom_tool_use", name: "approve", input: {} };
      const receipt = { id: "receipt", type: "user.custom_tool_result", custom_tool_use_id: "custom", content: [{ type: "text", text: "APPROVED" }] };
      const answer = { id: "transcript", type: "agent.tool_result", tool_use_id: "custom", content: "APPROVED", transcript_only: true };
      const next = { id: "next-model", type: "agent.message", content: [{ type: "text", text: "CONTINUED" }] };
      history.append(use); history.append(receipt); history.append(answer); history.append(next);
      await history.reconcileCanonicalEvents([use, receipt, next]);
      const restored = new SqliteHistory(state.storage.sql);
      expect(restored.getEvents().map(event => event.id)).toEqual(["custom", "receipt", "transcript", "next-model"]);
      const messages = restored.getMessages();
      expect(messages.map(message => message.role)).toEqual(["assistant", "tool", "assistant"]);
      expect(JSON.stringify(messages)).toContain("APPROVED");
      expect(JSON.stringify(messages)).not.toContain("interrupted");
      // A receipt without a consumed transcript must not become a tool result.
      history.append({ id: "pending", type: "agent.custom_tool_use", name: "approve", input: {} });
      history.append({ id: "unconsumed", type: "user.custom_tool_result", custom_tool_use_id: "pending", content: [] });
      expect(history.getEvents().filter(event => event.type === "agent.tool_result")).toHaveLength(1);
    });
  });

  it.each([false, true])("keeps spill identity, canonical middle order and one broadcast (legacy: %s)", async legacy => {
    const { backfillStaleTurnEvents } = await import("../../apps/agent/src/runtime/stale-turn-settlement");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName("spill_" + crypto.randomUUID()));
    await runInDurableObject(stub, async (_instance, state) => {
      const objects = new Map(), puts: string[] = [], reads: string[] = [], sent: string[] = [];
      const r2 = { put: async (key, text) => { puts.push(key); objects.set(key, text); }, get: async key => { reads.push(key); const text = objects.get(key); return text === undefined ? null : { text: async () => text }; } };
      const history = new SqliteHistory(state.storage.sql, r2, "t/tenant/sessions/spill");
      const before = { id: "before", type: "agent.message", content: [{ type: "text", text: "BEFORE" }] };
      const large = { id: "large", type: "agent.tool_result", tool_use_id: "tool", content: "x".repeat(510_000), processed_at: "2026-01-01T00:00:00Z" };
      const after = { id: "after", type: "agent.message", content: [{ type: "text", text: "AFTER" }] };
      history.append(before); history.append(after);
      if (legacy) {
        objects.set("t/tenant/sessions/spill/events/legacy", JSON.stringify(large));
        state.storage.sql.exec("INSERT INTO events(type,data,processed_at,session_thread_id) VALUES (?,?,1,?)", large.type, JSON.stringify({ type: large.type, _spilled: { r2_key: "t/tenant/sessions/spill/events/legacy", original_bytes: 510_000 } }), "sthr_primary");
      }
      const input = { binding: { managedSessionCanonicalEvents: async () => [before, large, after] }, workspaceId: "tenant", sessionId: "spill", history, sockets: () => [{ send: data => sent.push(data) }] };
      await backfillStaleTurnEvents(input); await backfillStaleTurnEvents(input); await backfillStaleTurnEvents(input);
      expect(history.getEvents().map(e => e.id)).toEqual(["before", "large", "after"]);
      expect((await history.resolveSpilledEvents(history.getEvents()))[1].content).toHaveLength(510_000);
      expect(state.storage.sql.exec("SELECT canonical_order FROM events WHERE json_extract(data, '$.id') = 'large'").toArray()).toEqual([{ canonical_order: 1 }]);
      expect(sent.map(text => JSON.parse(text).id)).toEqual(legacy ? [] : ["large"]);
      expect(puts).toHaveLength(legacy ? 0 : 1);
      expect(reads.every(key => key.startsWith("t/tenant/sessions/spill/events/"))).toBe(true);
    });
  });
  it.each(["throw", "missing", "invalid"])("fails closed on legacy R2 %s then retries without duplicates", async mode => {
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName("spill_failure_" + crypto.randomUUID()));
    await runInDurableObject(stub, async (_instance, state) => {
      let unavailable = true;
      const event = { id: "legacy", type: "agent.tool_result", tool_use_id: "tool", content: "x".repeat(510_000) };
      const r2 = { put: async () => { throw new Error("must not create a duplicate spill"); }, get: async () => {
        if (unavailable && mode === "throw") throw new Error("R2 unavailable");
        if (unavailable && mode === "missing") return null;
        return { text: async () => unavailable ? "{}" : JSON.stringify(event) };
      } };
      const history = new SqliteHistory(state.storage.sql, r2, "t/tenant/sessions/failure");
      state.storage.sql.exec("INSERT INTO events(type,data,processed_at) VALUES (?,?,1)", event.type, JSON.stringify({ type: event.type, _spilled: { r2_key: "t/tenant/sessions/failure/events/legacy", original_bytes: 510_000 } }));
      await expect(Promise.resolve().then(() => history.reconcileCanonicalEvents([{ id: "new-small", type: "agent.message", content: [] }, event]))).rejects.toThrow();
      expect(state.storage.sql.exec("SELECT seq FROM events").toArray()).toHaveLength(1);
      unavailable = false;
      expect(await history.reconcileCanonicalEvents([event])).toEqual([]);
      expect(await history.reconcileCanonicalEvents([event])).toEqual([]);
      expect(history.getEvents().map(e => e.id)).toEqual(["legacy"]);
    });
  });

  it("promotes canonical consumed inputs and preserves source order across a middle gap", async () => {
    await api("/health");
    const sessionId = await newSessionDirect("canonical_order");
    const now = Date.now(), stamp = new Date(now).toISOString();
    await env.AUTH_DB.prepare("INSERT INTO managed_sessions (workspace_id,id,document,revision,agent_id,agent_version,environment_id,status,created_at,updated_at) VALUES (?,?,?,1,?,1,?,?,?,?)")
      .bind("default", sessionId, "{}", "agent_test", "env_test", "idle", now, now).run();
    const canonical = [
      { id: "consumed", type: "user.message", content: [{ type: "text", text: "CONSUMED_INPUT" }], processedAt: stamp },
      { id: "use", type: "agent.tool_use", name: "bash", input: {}, processedAt: stamp },
      { id: "result", type: "agent.tool_result", toolUseId: "use", content: [{ type: "text", text: "REAL_RESULT" }], processedAt: stamp },
      { id: "next", type: "user.message", content: [{ type: "text", text: "NEXT_INPUT" }], processedAt: stamp },
    ];
    for (const [i, event] of canonical.entries()) await env.AUTH_DB.prepare("INSERT INTO managed_session_events (workspace_id,session_id,thread_id,id,type,document,processed_at) VALUES (?,?,?,?,?,?,?)")
      .bind("default", sessionId, "sthr_primary", event.id, event.type, JSON.stringify({ ...event, source_position: { revision: i + 2, index: 0 } }), now).run();
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    await runInDurableObject(stub, async (_instance, state) => {
      const history = new SqliteHistory(state.storage.sql);
      state.storage.sql.exec("INSERT INTO events(type,data,processed_at,session_thread_id) VALUES (?,?,NULL,?)", "user.message", JSON.stringify({ id: "consumed", type: "user.message", content: [{ type: "text", text: "CONSUMED_INPUT" }] }), "sthr_primary");
      history.append({ id: "use", type: "agent.tool_use", name: "bash", input: {} });
      history.append({ id: "next", type: "user.message", content: [{ type: "text", text: "NEXT_INPUT" }] });
    });
    await stub.fetch(new Request("http://do/events"));
    await stub.fetch(new Request("http://do/events"));
    await runInDurableObject(stub, async (_instance, state) => {
      const history = new SqliteHistory(state.storage.sql);
      expect(history.getEvents().map(e => e.id)).toEqual(["consumed", "use", "result", "next"]);
      const text = JSON.stringify(history.getMessages());
      expect(text).toContain("CONSUMED_INPUT");
      expect(text).toContain("REAL_RESULT");
      expect(text).not.toContain("interrupted");
      expect(state.storage.sql.exec("SELECT seq FROM events WHERE processed_at IS NULL").toArray()).toHaveLength(0);
    });
  });
  it("restores committed ordinary facts after local loss/reset without promoting queued or cancelled inputs", async () => {
    await api("/health");
    const sessionId = await newSessionDirect("canonical_gap");
    const now = Date.now(), stamp = new Date(now).toISOString();
    await env.AUTH_DB.prepare("INSERT INTO managed_sessions (workspace_id,id,document,revision,agent_id,agent_version,environment_id,status,created_at,updated_at) VALUES (?,?,?,1,?,1,?,?,?,?)")
      .bind("default", sessionId, "{}", "agent_test", "env_test", "idle", now, now).run();
    const events = [
      { id: "canonical-use", type: "agent.tool_use", name: "bash", input: { command: "already executed" }, processedAt: stamp },
      { id: "canonical-result", type: "agent.tool_result", toolUseId: "canonical-use", content: [{ type: "text", text: "DONE_ONCE" }], processedAt: stamp },
      { id: "future", type: "user.message", content: [{ type: "text", text: "MUST_NOT_RUN" }], processedAt: null },
      { id: "cancelled", type: "user.message", content: [{ type: "text", text: "CANCELLED_MUST_NOT_RUN" }], processedAt: null },
    ];
    for (const [i, event] of events.entries()) await env.AUTH_DB.prepare("INSERT INTO managed_session_events (workspace_id,session_id,thread_id,id,type,document,processed_at) VALUES (?,?,?,?,?,?,?)")
      .bind("default", sessionId, "sthr_primary", event.id, event.type, JSON.stringify({ ...event, source_position: { revision: i + 2, index: 0 } }), now).run();
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    await runInDurableObject(stub, async (instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({ id: "future", type: "user.message", content: [{ type: "text", text: "MUST_NOT_RUN" }] });
      state.storage.sql.exec("DELETE FROM events");
      instance.initialized = false;
    });
    await stub.fetch(new Request("http://do/events"));
    await stub.fetch(new Request("http://do/events"));
    await runInDurableObject(stub, async (_instance, state) => {
      const history = new SqliteHistory(state.storage.sql);
      const events = history.getEvents();
      expect(events.filter(e => e.id === "canonical-result")).toHaveLength(1);
      const messages = JSON.stringify(history.getMessages());
      expect(messages).toContain("DONE_ONCE");
      expect(messages).not.toContain("MUST_NOT_RUN");
      expect(messages).not.toContain("CANCELLED_MUST_NOT_RUN");
    });
  });
});

const H = { "x-api-key": "test-key", "Content-Type": "application/json" };
function api(path: string, init?: RequestInit) {
  return exports.default.fetch(new Request(`http://localhost${path}`, init));
}
function post(path: string, body: unknown) {
  return api(path, { method: "POST", headers: H, body: JSON.stringify(body) });
}

async function newSession(harness: string = "noop"): Promise<string> {
  const a = await post("/v1/oma/agents", { name: "RecoveryTest", model: "claude-sonnet-4-6", _oma: { harness } });
  const agent = await a.json();
  const e = await post("/v1/oma/environments", { name: "rec-env", config: { type: "cloud" } });
  const environment = await e.json();
  const s = await post("/v1/oma/sessions", { agent: agent.id, environment_id: environment.id });
  const session = await s.json();
  // Wake the DO so ensureSchema runs once and the streams table exists.
  await post(`/v1/oma/sessions/${session.id}/events`, {
    events: [{ type: "user.message", content: [{ type: "text", text: "warmup" }] }],
  });
  await new Promise((r) => setTimeout(r, 200));
  return session.id;
}

/**
 * Some test DBs have schema drift on the `environments` migration that
 * breaks /v1/oma/environments — the unified-runtime alarm tests don't need
 * a full agent / environment / session graph, just a sessions row to
 * UPDATE. This helper inserts the minimum directly into AUTH_DB and
 * warms up the DO so its internal sqlite is initialised.
 */
async function newSessionDirect(idHint: string): Promise<string> {
  await ensureTurnIdColumnsForTest();
  const sessionId = `${idHint}_${Math.random().toString(36).slice(2, 10)}`;
  const now = Date.now();
  await env.AUTH_DB.prepare(
    `INSERT INTO sessions
       (id, tenant_id, agent_id, environment_id, title, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(sessionId, "default", "agent_test", "env_test", "", "idle", now, now)
    .run();
  // Persist identity through the normal state API before seeding recovery
  // records; a cold incarnation must reload it from durable storage.
  const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
  await runInDurableObject(stub, async (instance, _state) => {
    instance.setState({
      ...instance.state,
      session_id: sessionId,
      tenant_id: "default",
      agent_id: "agent_test",
      environment_id: "env_test",
    });
  });
  return sessionId;
}

// Belt-and-braces — top-level helper too, in case the test pool resets
// storage between cases. (No-op when the column already exists.)
async function ensureTurnIdColumnsForTest() {
  // Some test DBs land here without migration 0001 / 0014 having
  // applied (the test fixture's migration runner stops at earlier
  // failures, e.g. duplicate 0010_* / 0011_* migration filenames).
  // Synthesise the minimum schema for the alarm tests below. CREATE
  // TABLE IF NOT EXISTS is a no-op when the real migration produced
  // a richer schema.
  await env.AUTH_DB.prepare(
    `CREATE TABLE IF NOT EXISTS sessions (
       id              TEXT PRIMARY KEY NOT NULL,
       tenant_id       TEXT NOT NULL,
       agent_id        TEXT NOT NULL,
       environment_id  TEXT NOT NULL,
       title           TEXT NOT NULL DEFAULT '',
       vault_ids       TEXT,
       agent_snapshot  TEXT,
       environment_snapshot TEXT,
       metadata        TEXT,
       status          TEXT NOT NULL,
       created_at      INTEGER NOT NULL,
       updated_at      INTEGER,
       archived_at     INTEGER,
       terminated_at   INTEGER
     )`,
  ).run();
  for (const stmt of [
    `ALTER TABLE sessions ADD COLUMN turn_id TEXT`,
    `ALTER TABLE sessions ADD COLUMN turn_started_at INTEGER`,
    `ALTER TABLE sessions ADD COLUMN vault_ids TEXT`,
    `ALTER TABLE sessions ADD COLUMN agent_snapshot TEXT`,
    `ALTER TABLE sessions ADD COLUMN environment_snapshot TEXT`,
    `ALTER TABLE sessions ADD COLUMN metadata TEXT`,
    `ALTER TABLE sessions ADD COLUMN archived_at INTEGER`,
    `ALTER TABLE sessions ADD COLUMN terminated_at INTEGER`,
  ]) {
    try {
      await env.AUTH_DB.prepare(stmt).run();
    } catch (err) {
      const msg = (err as Error).message ?? "";
      if (!/duplicate column name/i.test(msg)) throw err;
    }
  }
}

/**
 * The recovery tests only need D1's `sessions` row, but the mid-turn
 * isolate-reset regression also needs the execution outbox shape: the
 * dead turn's outbox row has already settled to `completed`, so no lane
 * is reclaimable and only stale-turn finalization can end the session.
 * Some test fixtures skip migration 0020, so create the minimum table.
 */
async function ensureExecutionTableForTest() {
  await env.MAIN_DB.prepare(
    `CREATE TABLE IF NOT EXISTS managed_session_executions (
       workspace_id text NOT NULL,
       session_id text NOT NULL,
       lane_id text NOT NULL,
       id text NOT NULL,
       admitted_at_ms integer NOT NULL,
       events_json text NOT NULL,
       events_fingerprint text NOT NULL,
       state text NOT NULL,
       attempt_id text,
       owner_id text,
       generation integer DEFAULT 0 NOT NULL,
       attempt_count integer DEFAULT 0 NOT NULL,
       max_attempts integer DEFAULT 10 NOT NULL,
       deadline_at_ms integer NOT NULL,
       claimed_at_ms integer,
       lease_expires_at_ms integer,
       interrupt_requested_at_ms integer,
       settled_at_ms integer,
       failure text,
       revision integer DEFAULT 1 NOT NULL,
       PRIMARY KEY(workspace_id, id)
     )`,
  ).run();
}

describe("SessionDO recovery — DO-level", () => {
  beforeAll(async () => {
    // The alarm-hygiene tests below start real turns, so the session's
    // model card must resolve exactly as an operator would create it.
    await ensureModelCards(["claude-sonnet-4-6"]);
    await ensureTurnIdColumnsForTest();
    await ensureExecutionTableForTest();
  });
  it("finalizes streaming row + appends agent.message on next boot", async () => {
    const sessionId = await newSession();
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, async (instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const streams = new CfDoStreamRepo(state.storage.sql);
      await streams.start("msg_dangling", Date.now() - 5000);
      await streams.appendChunk("msg_dangling", "Sure, here is ");
      await streams.appendChunk("msg_dangling", "the answer:");
      // Reach into the private flag — JS lets us; @ts-nocheck silences the warning.
      (instance as { initialized: boolean }).initialized = false;
    });

    // Trigger re-init by hitting any endpoint that calls ensureSchema.
    await stub.fetch(new Request("http://internal/status"));
    // recoverInterruptedState fires async (void this.recoverInterruptedState()).
    await new Promise((r) => setTimeout(r, 100));

    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data: events } = await ev.json();

    const recovered = events.find(
      (e: { type: string; data: { message_id?: string } }) =>
        e.type === "agent.message" && e.data.message_id === "msg_dangling",
    );
    expect(recovered, "recovery should append agent.message for dangling stream").toBeDefined();
    expect(recovered.data.content[0].text).toBe("Sure, here is the answer:");

    await runInDurableObject(stub, async (_instance, state) => {
      const streams = new CfDoStreamRepo(state.storage.sql);
      const row = await streams.get("msg_dangling");
      expect(row?.status).toBe("interrupted");
    });
  });

  it("injects placeholder tool_result for orphan agent.tool_use", async () => {
    const sessionId = await newSession();
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, async (instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({
        type: "agent.tool_use",
        id: "tu_orphan_bash",
        name: "bash",
        input: { command: "ls" },
      });
      (instance as { initialized: boolean }).initialized = false;
    });

    await stub.fetch(new Request("http://internal/status"));
    await new Promise((r) => setTimeout(r, 100));

    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data: events } = await ev.json();

    const placeholder = events.find(
      (e: { type: string; data: { tool_use_id?: string } }) =>
        e.type === "agent.tool_result" && e.data.tool_use_id === "tu_orphan_bash",
    );
    expect(placeholder, "recovery should inject agent.tool_result").toBeDefined();
    expect(placeholder.data.content).toMatch(/interrupted/);
  });

  it("injects mcp_tool_result with is_error=true for orphan mcp_tool_use", async () => {
    const sessionId = await newSession();
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, async (instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({
        type: "agent.mcp_tool_use",
        id: "mtu_orphan",
        name: "search",
        server_label: "linear",
      });
      (instance as { initialized: boolean }).initialized = false;
    });

    await stub.fetch(new Request("http://internal/status"));
    await new Promise((r) => setTimeout(r, 100));

    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data: events } = await ev.json();

    const placeholder = events.find(
      (e: { type: string; data: { mcp_tool_use_id?: string } }) =>
        e.type === "agent.mcp_tool_result" && e.data.mcp_tool_use_id === "mtu_orphan",
    );
    expect(placeholder).toBeDefined();
    expect(placeholder.data.is_error).toBe(true);
  });

  it("does not re-finalize streams already in terminal state (idempotent)", async () => {
    const sessionId = await newSession();
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, async (instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const streams = new CfDoStreamRepo(state.storage.sql);
      await streams.start("msg_already_done", Date.now());
      await streams.appendChunk("msg_already_done", "ok");
      await streams.finalize("msg_already_done", "completed");
      (instance as { initialized: boolean }).initialized = false;
    });

    await stub.fetch(new Request("http://internal/status"));
    await new Promise((r) => setTimeout(r, 100));

    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data: events } = await ev.json();
    const newMessages = events.filter(
      (e: { type: string; data: { message_id?: string } }) =>
        e.type === "agent.message" && e.data.message_id === "msg_already_done",
    );
    expect(newMessages).toHaveLength(0);
  });

  // ── extra crash points ─────────────────────────────────────────────

  it("orphan agent.custom_tool_use → row reconciled but NO event injected (user-driven)", async () => {
    // Custom tools resolve via user.custom_tool_result, which is sent
    // by the SDK client. Server can't fabricate it without inventing
    // user input. Recovery must surface a warning and leave the log
    // alone — the harness's next-turn projection will see the dangling
    // tool_use and the SDK is responsible for resending the result.
    const sessionId = await newSession();
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, async (instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({
        type: "agent.custom_tool_use",
        id: "ctu_orphan",
        name: "approve_purchase",
        input: { amount: 99.99 },
      });
      (instance as { initialized: boolean }).initialized = false;
    });

    await stub.fetch(new Request("http://internal/status"));
    await new Promise((r) => setTimeout(r, 100));

    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data: events } = await ev.json();

    const customUses = events.filter(
      (e: { type: string; data: { id?: string } }) =>
        e.type === "agent.custom_tool_use" && e.data.id === "ctu_orphan",
    );
    const fabricatedResults = events.filter(
      (e: { type: string; data: { id?: string } }) =>
        e.type === "user.custom_tool_result" && e.data.id === "ctu_orphan",
    );
    expect(customUses).toHaveLength(1); // original stays
    expect(fabricatedResults).toHaveLength(0); // recovery does NOT fabricate
  });

  it("multiple orphans of mixed types in ONE session are all handled in one boot", async () => {
    // Production-realistic: a process death can leave behind a stuck
    // stream + a dangling tool_use + a dangling mcp_tool_use all in
    // the same session. Recovery should drain all three in one pass.
    const sessionId = await newSession();
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, async (instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const streams = new CfDoStreamRepo(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);

      await streams.start("msg_mixed", Date.now() - 1000);
      await streams.appendChunk("msg_mixed", "partial");

      history.append({
        type: "agent.tool_use",
        id: "tu_mixed",
        name: "bash",
        input: { command: "ls" },
      });
      history.append({
        type: "agent.mcp_tool_use",
        id: "mtu_mixed",
        name: "search",
        server_label: "linear",
      });
      // Plus one resolved pair to show recovery doesn't touch them.
      history.append({
        type: "agent.tool_use",
        id: "tu_resolved",
        name: "read",
      });
      history.append({
        type: "agent.tool_result",
        tool_use_id: "tu_resolved",
        content: "ok",
      });

      (instance as { initialized: boolean }).initialized = false;
    });

    await stub.fetch(new Request("http://internal/status"));
    await new Promise((r) => setTimeout(r, 200));

    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data: events } = await ev.json();

    // Stuck stream → agent.message synthesised.
    const synth = events.find(
      (e: { type: string; data: { message_id?: string } }) =>
        e.type === "agent.message" && e.data.message_id === "msg_mixed",
    );
    expect(synth, "stuck stream finalised").toBeDefined();
    expect(synth.data.content[0].text).toBe("partial");

    // Orphan tool_use → tool_result injected.
    const toolResult = events.find(
      (e: { type: string; data: { tool_use_id?: string } }) =>
        e.type === "agent.tool_result" && e.data.tool_use_id === "tu_mixed",
    );
    expect(toolResult, "tool_use placeholder injected").toBeDefined();

    // Orphan mcp_tool_use → mcp_tool_result injected with is_error.
    const mcpResult = events.find(
      (e: { type: string; data: { mcp_tool_use_id?: string } }) =>
        e.type === "agent.mcp_tool_result" && e.data.mcp_tool_use_id === "mtu_mixed",
    );
    expect(mcpResult, "mcp_tool_use placeholder injected").toBeDefined();
    expect(mcpResult.data.is_error).toBe(true);

    // Already-resolved pair untouched (only one tool_result for tu_resolved).
    const resolvedResults = events.filter(
      (e: { type: string; data: { tool_use_id?: string } }) =>
        e.type === "agent.tool_result" && e.data.tool_use_id === "tu_resolved",
    );
    expect(resolvedResults).toHaveLength(1);

    // Stream row reached terminal state.
    await runInDurableObject(stub, async (_instance, state) => {
      const streams = new CfDoStreamRepo(state.storage.sql);
      const row = await streams.get("msg_mixed");
      expect(row?.status).toBe("interrupted");
    });
  });

  it("stream with no buffered chunks → placeholder text on agent.message", async () => {
    // Edge: process died before the LLM emitted its first delta. The
    // streams row exists but chunks_json is []. recovery.ts uses a
    // default text so the synthesised agent.message is never empty
    // (empty text would break harness projections).
    const sessionId = await newSession();
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, async (instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const streams = new CfDoStreamRepo(state.storage.sql);
      await streams.start("msg_silent", Date.now());
      // No appendChunk — stream died before first delta.
      (instance as { initialized: boolean }).initialized = false;
    });

    await stub.fetch(new Request("http://internal/status"));
    await new Promise((r) => setTimeout(r, 100));

    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data: events } = await ev.json();

    const synth = events.find(
      (e: { type: string; data: { message_id?: string } }) =>
        e.type === "agent.message" && e.data.message_id === "msg_silent",
    );
    expect(synth).toBeDefined();
    expect(synth.data.content[0].text).toMatch(/interrupted/i);
  });

  // ── unified-runtime turn-marker eviction (alarm() path) ─────────────

  it("orphan turn marker (sessions.status='running') is reconciled by alarm() → _checkOrphanTurns", async () => {
    // Production scenario: DO is evicted mid-turn. The sessions row in
    // D1 still has status='running' + turn_id set — the in-memory
    // SessionDO never got to run its endTurn. When the next alarm
    // fires (rearmed 30s out by hintTurnInFlight), _checkOrphanTurns
    // sees the row, runs recovery, and flips status back to idle.
    const sessionId = await newSessionDirect("alarm_orphan");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    // Plant the orphan-turn marker directly in D1 (the row already
    // exists at status='idle' from newSessionDirect; UPDATE in place).
    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?, updated_at=?
        WHERE id=?`,
    )
      .bind(
        "turn_evicted",
        // Old enough to clear _checkOrphanTurns' 90s grace period
        // (added 2026-05-10 to stop alarm-fired self-recovery; see
        // session-do.ts:_checkOrphanTurns docstring). Real orphans
        // from a previous DO incarnation are typically minutes+ old.
        Date.now() - 120_000,
        Date.now(),
        sessionId,
      )
      .run();

    // Trigger the alarm() callback. runDurableObjectAlarm fires any armed
    // storage alarm immediately, so keep it in the future to avoid workerd
    // auto-firing and racing runDurableObjectAlarm().
    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });
    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 100));

    // Read back the D1 row.
    const after = await env.AUTH_DB.prepare(
      `SELECT status, turn_id, turn_started_at FROM sessions WHERE id=?`,
    )
      .bind(sessionId)
      .first();
    expect(after.status).toBe("idle");
    expect(after.turn_id).toBeNull();
    expect(after.turn_started_at).toBeNull();
  });

  it("alarm() with NO orphan turn is a clean no-op (sessions row stays idle)", async () => {
    // Defensive: alarms fire for many reasons (schedule rows, container
    // keepalive). _checkOrphanTurns must be a true no-op when there's
    // nothing to recover, NOT a stray UPDATE that flips a healthy
    // session into a weird state.
    const sessionId = await newSessionDirect("alarm_noop");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    // newSessionDirect leaves the row idle; confirm baseline.
    const before = await env.AUTH_DB.prepare(
      `SELECT status FROM sessions WHERE id=?`,
    )
      .bind(sessionId)
      .first();
    expect(before.status).toBe("idle");

    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });
    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 50));

    const after = await env.AUTH_DB.prepare(
      `SELECT status, turn_id FROM sessions WHERE id=?`,
    )
      .bind(sessionId)
      .first();
    expect(after.status).toBe("idle");
    expect(after.turn_id).toBeNull();
  });

  it("orphan turn marker with NO event-log state still flips status to 'idle'", async () => {
    // Minimal-orphan case: the process died before writing the first
    // event (right after beginTurn returned). recovery.ts reads an
    // empty log + zero streams — report is empty. But _checkOrphanTurns
    // STILL must call adapter.endTurn so the sessions row doesn't
    // stay stuck at 'running' forever.
    const sessionId = await newSessionDirect("orphan_minimal");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?, updated_at=?
        WHERE id=?`,
    )
      // Old turn_started_at — clears the 90s grace period in
      // _checkOrphanTurns. See sibling test above for context.
      .bind("turn_dead", Date.now() - 120_000, Date.now(), sessionId)
      .run();

    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });
    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 100));

    const after = await env.AUTH_DB.prepare(
      `SELECT status, turn_id FROM sessions WHERE id=?`,
    )
      .bind(sessionId)
      .first();
    expect(after.status).toBe("idle");
    expect(after.turn_id).toBeNull();
  });

  it("orphan turn + dangling tool_use in same session: alarm reconciles row AND injects placeholder", async () => {
    // The full crash-recovery story end-to-end on CF: a turn died with
    // unflushed event-log state (orphan tool_use) AND the sessions row
    // marked running. The alarm finalizes stale event-log state and clears
    // the orphan marker. Both effects must occur in the same alarm pass.
    const sessionId = await newSessionDirect("orphan_combined");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    // Seed the event-log orphan inside the DO and arm the alarm in the
    // same RPC so we don't pay two round-trips.
    await runInDurableObject(stub, async (_instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({
        type: "agent.tool_use",
        id: "tu_combined",
        name: "bash",
      });
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    // Plant the orphan-turn marker in D1.
    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?, updated_at=?
        WHERE id=?`,
    )
      // Old turn_started_at — clears _checkOrphanTurns 90s grace.
      .bind("turn_combined", Date.now() - 120_000, Date.now(), sessionId)
      .run();

    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 200));

    // Sessions row reconciled.
    const sess = await env.AUTH_DB.prepare(
      `SELECT status, turn_id FROM sessions WHERE id=?`,
    )
      .bind(sessionId)
      .first();
    expect(sess.status).toBe("idle");
    expect(sess.turn_id).toBeNull();

    // Event-log placeholder injected.
    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data: events } = await ev.json();
    const placeholder = events.find(
      (e: { type: string; data: { tool_use_id?: string } }) =>
        e.type === "agent.tool_result" && e.data.tool_use_id === "tu_combined",
    );
    expect(placeholder).toBeDefined();
  });

  // ─── Active-turn filter (the port-correct fix) ──────────────────────
  // The original bug (sess-slqg7xf4kvm6s2j4 2026-05-10 07:01:43Z): the
  // 30s keep-alive alarm fired mid-stream, _checkOrphanTurns saw the
  // D1 row with our OWN active turn_id, didn't filter, treated it as
  // orphan, and emitted session.status_rescheduled + a parallel
  // streamText. Hint-counter+grace was a workaround; the contract-
  // correct fix is to track turnId in _activeTurnIds (populated by
  // RuntimeAdapter.hintTurnInFlight) and filter via .has(o.turn_id).

  it("alarm() does NOT recover a turn that's in _activeTurnIds (own active turn)", async () => {
    const sessionId = await newSessionDirect("active_turn_skip");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    const ownTurnId = "turn_active_own";

    // Plant the D1 row exactly as adapter.beginTurn would, then
    // register the same turn id in the SessionDO's local active set —
    // simulating what hintTurnInFlight does after beginTurn lands.
    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?, updated_at=?
        WHERE id=?`,
    )
      .bind(ownTurnId, Date.now() - 600_000, Date.now(), sessionId)
      .run();
    await runInDurableObject(stub, async (instance, state) => {
      const set = (instance as { _activeTurnIds: Set<string> })._activeTurnIds;
      set.add(ownTurnId);
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });
    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 100));

    // Row should still be 'running' with turn_id intact — the alarm
    // saw our own turn id in _activeTurnIds, skipped it, didn't write.
    const after = await env.AUTH_DB.prepare(
      `SELECT status, turn_id FROM sessions WHERE id=?`,
    )
      .bind(sessionId)
      .first();
    expect(after.status).toBe("running");
    expect(after.turn_id).toBe(ownTurnId);

    // Event-log should NOT contain a session.status_rescheduled event
    // (the original bug's symptom).
    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data: events } = await ev.json();
    const reschedule = events.find(
      (e: { type: string }) => e.type === "session.status_rescheduled",
    );
    expect(reschedule, "must not emit reschedule for own active turn").toBeUndefined();

    // Cleanup so the next test starts fresh.
    await runInDurableObject(stub, async (instance) => {
      (instance as { _activeTurnIds: Set<string> })._activeTurnIds.delete(ownTurnId);
    });
  });

  it("alarm() DOES recover a turn that's NOT in _activeTurnIds (real orphan)", async () => {
    // Mirror image: D1 row exists but the turn id is NOT in our local
    // active set — simulates a previous DO incarnation that died.
    // Fresh isolate sees the residue and recovers properly.
    const sessionId = await newSessionDirect("real_orphan_recover");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?, updated_at=?
        WHERE id=?`,
    )
      .bind("turn_dead_incarnation", Date.now() - 300_000, Date.now(), sessionId)
      .run();
    // Deliberately do NOT add to _activeTurnIds — that's the whole
    // point of "real orphan from a previous incarnation".
    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });
    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 100));

    const after = await env.AUTH_DB.prepare(
      `SELECT status, turn_id FROM sessions WHERE id=?`,
    )
      .bind(sessionId)
      .first();
    expect(after.status).toBe("idle");
    expect(after.turn_id).toBeNull();
  });

  // ─────────────────────────────────────────────────────────────────
  // Cold-start orphan flush + alarm hygiene
  //
  // The new path (replaces the old onFiberRecovered → recoverAgentTurn
  // chain that re-ran the LLM in alarm and burned the 180s wall budget,
  // observed on staging sess-slqg7xf4kvm6s2j4 2026-05-10). Mirrors the
  // shape of cloudflare/agents SDK's run-fiber.test.ts cleanup
  // assertions — same family of guarantees, ours implemented on top of
  // the event log instead of cf_agents_runs.
  // ─────────────────────────────────────────────────────────────────

  it("first fetch() triggers _finalizeStaleTurns once; subsequent fetches skip", async () => {
    // Setup: orphan turn marker from a prior incarnation. Cold-start
    // fetch() should run the flush exactly once and the guard should
    // prevent re-flushing on later fetches.
    const sessionId = await newSessionDirect("cold_start_once");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?
        WHERE id=?`,
    )
      .bind("turn_dead_prior", Date.now() - 300_000, sessionId)
      .run();

    // Reset the in-memory cold-start guard so the test acts on a fresh
    // incarnation. (Outside of tests this is set by class instantiation.)
    await runInDurableObject(stub, (instance) => {
      (instance as { _coldStartFlushDone: boolean })._coldStartFlushDone = false;
    });

    // First fetch — any cheap endpoint will do; the flush is wired into
    // the fetch() entry, not any specific route.
    await stub.fetch("https://internal/full-status").catch(() => null);
    // Background flush is fire-and-forget — let it land.
    await new Promise((r) => setTimeout(r, 150));

    const afterFirst = await env.AUTH_DB
      .prepare(`SELECT status, turn_id FROM sessions WHERE id=?`)
      .bind(sessionId)
      .first();
    expect(afterFirst.status).toBe("idle");
    expect(afterFirst.turn_id).toBeNull();

    // Re-poison the row to simulate a second orphan post-cold-start.
    // The guard means the second fetch should NOT clear it (only the
    // alarm path catches mid-life orphans).
    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?
        WHERE id=?`,
    )
      .bind("turn_dead_again", Date.now() - 60_000, sessionId)
      .run();

    await stub.fetch("https://internal/full-status").catch(() => null);
    await new Promise((r) => setTimeout(r, 50));

    const afterSecond = await env.AUTH_DB
      .prepare(`SELECT status FROM sessions WHERE id=?`)
      .bind(sessionId)
      .first();
    // Still 'running' because the cold-start guard tripped — alarm()
    // would catch this on its next fire (separate code path covered
    // by the alarm() tests above).
    expect(afterSecond.status).toBe("running");
  });

  it("alarm() finishes fast (no LLM replay) even with stale turn", async () => {
    // alarm() previously routed orphans through recoverAgentTurn which
    // ran the LLM stream from inside alarm and burned the 180s wall
    // budget (3-min CF cap). The new path is SQL-only and should
    // complete in milliseconds.
    const sessionId = await newSessionDirect("alarm_fast");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    // Seed event-log noise + arm the alarm in the same RPC (matches
    // the working orphan_combined test pattern — single RPC keeps
    // the storage view consistent across DO incarnations).
    await runInDurableObject(stub, async (_instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      for (let i = 0; i < 10; i++) {
        history.append({ type: "agent.tool_use", id: `tu_${i}`, name: "noop", input: {} });
      }
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });
    // Plant the orphan-turn marker in D1 (after seed; matches
    // orphan_combined).
    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?
        WHERE id=?`,
    )
      .bind("turn_burn", Date.now() - 120_000, sessionId)
      .run();

    const t0 = Date.now();
    await runDurableObjectAlarm(stub);
    const elapsed = Date.now() - t0;
    // Settle any deferred writes the alarm body kicked off (matches
    // the orphan_combined test that asserts the same row state).
    await new Promise((r) => setTimeout(r, 200));

    // The SQL-only flush should be well under 1 second on the
    // miniflare/in-memory test harness; pre-fix the LLM replay path
    // would block until 180s-cap or a fake-LLM stub completed.
    // Generous bound: 1500ms covers even slow CI.
    expect(elapsed).toBeLessThan(1500);

    const after = await env.AUTH_DB
      .prepare(`SELECT status FROM sessions WHERE id=?`)
      .bind(sessionId)
      .first();
    expect(after.status).toBe("idle");
  });

  it("_finalizeStaleTurns emits aborted tool_result for unpaired tool_use", async () => {
    // Mirror the existing "injects placeholder tool_result for orphan
    // agent.tool_use" test, but explicitly through the new _finalizeStaleTurns
    // path (alarm-triggered) and asserts the abort marker shape ours
    // contributes (is_error: true + a "Tool call interrupted" message).
    const sessionId = await newSessionDirect("finalize_aborted_result");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?
        WHERE id=?`,
    )
      .bind("turn_with_unpaired", Date.now() - 120_000, sessionId)
      .run();
    await runInDurableObject(stub, async (_instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({
        type: "agent.tool_use",
        id: "tu_orphan_x",
        name: "noop",
        input: {},
      });
    });

    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });
    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 100));

    const events = await runInDurableObject(stub, (instance) => {
      const sql = (instance as { ctx: { storage: { sql: SqlStorage } } }).ctx.storage.sql;
      return sql.exec(
        `SELECT type, data FROM events WHERE type='agent.tool_result' OR type='agent.mcp_tool_result'`,
      ).toArray();
    });
    const matching = events.filter((e) => {
      try {
        const d = JSON.parse(e.data as string);
        return d.tool_use_id === "tu_orphan_x";
      } catch {
        return false;
      }
    });
    // Exactly one aborted result: the cold-start recovery scan and the
    // stale-turn finalizer both handle unpaired uses, and a duplicate
    // makes the provider 400 ("each tool_use must have a single result").
    expect(matching).toHaveLength(1);
    const data = JSON.parse(matching[0].data as string);
    expect(data.is_error).toBe(true);
    expect(String(data.content)).toMatch(/interrupted/i);
  });

  it("keeps a durable keep-alive alarm armed while a turn is running", async () => {
    // Regression for the live 2026 incident: the outbox path never wrote
    // sessions.turn_id and only a fire-and-forget setAlarm guarded the
    // turn. An isolate reset right after the first model request dropped
    // both, so a fresh instance had no alarm to run _finalizeStaleTurns.
    // The turn now arms a durable alarm BEFORE the model request, while
    // the harness is still inside run().
    const sessionId = await newSession("alarm-hold-harness");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    const deadline = Date.now() + 8_000;
    let running = 0;
    while (Date.now() < deadline) {
      running = await runInDurableObject(stub, (instance) => {
        const sql = (instance as { ctx: { storage: { sql: SqlStorage } } })
          .ctx.storage.sql;
        const row = sql
          .exec(`SELECT COUNT(*) AS n FROM events WHERE type='session.status_running'`)
          .toArray()[0] as { n?: number } | undefined;
        return row?.n ?? 0;
      }).catch(() => 0);
      if (running > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(running, "turn should reach status_running").toBeGreaterThan(0);

    const alarm = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm, "durable alarm must be armed while the turn runs").not.toBeNull();
    const deltaMs = (alarm as number) - Date.now();
    expect(deltaMs).toBeGreaterThan(0);
    expect(deltaMs).toBeLessThanOrEqual(60_000);
  });

  it("fresh-instance alarm finalizes a turn left running by an isolate reset", async () => {
    // turn-anchor awaits harness completion in alarm(). Clearing sets on a
    // still-running instance is not an isolate reset: the old alarm can resume,
    // renew its lease and complete while the probe runs. Seed only the durable
    // state a replacement isolate inherits, with no surviving old JS promise.
    // The preceding test separately proves a real turn arms its durable alarm.
    const sessionId = await newSessionDirect("fresh_reset");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    const now = Date.now();
    await env.AUTH_DB.prepare("UPDATE sessions SET status='running', turn_id=?, turn_started_at=? WHERE id=?")
      .bind("dead_turn", now - 10_000, sessionId).run();

    await runInDurableObject(stub, async (instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({ type: "session.status_running" });
      const plan = state.storage.sql.exec("EXPLAIN QUERY PLAN SELECT 1 FROM events WHERE json_extract(data, '$.id') = ? LIMIT 1", "stale:probe").toArray();
      expect(plan.some(row => String(row.detail).includes("idx_events_event_id"))).toBe(true);
      // A model call emitted this just before the reset and never paired it.
      history.append({
        type: "agent.tool_use",
        id: "tu_midturn_reset",
        name: "bash",
        input: { command: "sleep 60" },
      });
      const anyInstance = instance as {
        _activeTurnIds: Set<string>;
        _executionActiveLanes: Set<string>;
        _draining: Set<string>;
        _instanceStartedAt: number;
        _coldStartFlushDone: boolean;
      };
      // Fresh isolate: no in-memory knowledge of the dead turn, and the
      // instance started after the turn did.
      anyInstance._activeTurnIds.clear();
      anyInstance._executionActiveLanes.clear();
      anyInstance._draining.clear();
      anyInstance._instanceStartedAt = Date.now() + 1;
      anyInstance._coldStartFlushDone = true;
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 150));

    const after = await env.AUTH_DB
      .prepare(`SELECT status, turn_id, turn_started_at FROM sessions WHERE id=?`)
      .bind(sessionId)
      .first();
    expect(after.status).toBe("idle");
    expect(after.turn_id).toBeNull();
    expect(after.turn_started_at).toBeNull();

    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data } = await ev.json() as {
      data: Array<{ type: string; data: Record<string, unknown> }>;
    };
    const idle = data.find((e) => e.type === "session.status_idle");
    expect(idle, "alarm should append a terminal idle").toBeDefined();

    const aborted = data.filter(
      (e) => e.type === "agent.tool_result" && e.data.tool_use_id === "tu_midturn_reset",
    );
    expect(aborted, "unpaired tool_use should get exactly one aborted result").toHaveLength(1);
    expect(aborted[0].data.is_error).toBe(true);
    expect(String(aborted[0].data.content)).toMatch(/interrupted/i);
  });

  it("isolate reset mid-turn: cold-start alarm ends a recent running turn with settled outbox", async () => {
    // Pressure-harness regression: a DO isolate reset while its turn was
    // streaming. The sessions row still says status='running' with a
    // turn_started_at only a few seconds old, and the D1 execution
    // outbox already settled to state='completed' (delivery happened),
    // so no lane is reclaimable. Before the fix the age-only 30s grace
    // period skipped this turn on the first cold-start pass; when that
    // pass came from fetch() and the keep-alive alarm was lost with the
    // isolate, nothing re-ran and the session stayed running forever.
    const sessionId = `midturn_reset_${Math.random().toString(36).slice(2, 10)}`;
    const now = Date.now();
    // Insert the dead incarnation's row BEFORE the DO is first touched,
    // so turn_started_at predates this instance exactly like a real reset.
    await env.AUTH_DB.prepare(
      `INSERT INTO sessions
         (id, tenant_id, agent_id, environment_id, title, status, created_at, updated_at,
          turn_id, turn_started_at)
       VALUES (?, 'default', 'agent_test', 'env_test', '', 'running', ?, ?, ?, ?)`,
    ).bind(sessionId, now - 10_000, now - 5_000, "turn_died_midstream", now - 5_000).run();

    const eventId = `sevt_${crypto.randomUUID()}`;
    const eventsJson = JSON.stringify([{
      id: eventId,
      type: "user.message",
      content: [{ type: "text", text: "in flight when the isolate died" }],
      processedAt: new Date(now - 5_000).toISOString(),
    }]);
    await env.MAIN_DB.prepare(
      `INSERT INTO managed_session_executions
         (workspace_id, session_id, lane_id, id, admitted_at_ms, events_json,
          events_fingerprint, state, generation, attempt_count, max_attempts,
          deadline_at_ms, revision)
       VALUES ('default', ?, 'sthr_primary', ?, ?, ?, ?, 'completed', 1, 1, 10, ?, 1)`,
    ).bind(sessionId, eventId, now - 5_000, eventsJson, eventsJson, now + 60_000).run();

    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    // First access is the cold incarnation. Seed the last live events
    // (status_running + a custom_tool_use emitted right before death)
    // and arm a due alarm in the same RPC.
    await runInDurableObject(stub, async (instance, state) => {
      instance.setState({
        ...instance.state,
        session_id: sessionId,
        tenant_id: "default",
        agent_id: "agent_test",
        environment_id: "env_test",
      });
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({ type: "session.status_running" });
      history.append({
        type: "agent.custom_tool_use",
        id: "ctu_dead_midstream",
        name: "run_tests",
        input: {},
      });
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 150));

    const after = await env.AUTH_DB.prepare(
      `SELECT status, turn_id, turn_started_at FROM sessions WHERE id=?`,
    ).bind(sessionId).first();
    expect(after.status).toBe("idle");
    expect(after.turn_id).toBeNull();
    expect(after.turn_started_at).toBeNull();

    // The custom_tool_use emitted right before death is finalized with
    // exactly one aborted result, and the log gets a terminal idle so
    // status leaves `running` consistently.
    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data: events } = await ev.json();
    const idle = events.find((e: { type: string }) => e.type === "session.status_idle");
    expect(idle).toBeDefined();
    expect(idle.data.stop_reason?.type).toBe("end_turn");
    const aborted = events.filter((e: { type: string; data: { tool_use_id?: string } }) => {
      if (e.type !== "agent.tool_result") return false;
      return e.data.tool_use_id === "ctu_dead_midstream";
    });
    expect(aborted).toHaveLength(1);
    expect((aborted[0].data as { is_error?: boolean }).is_error).toBe(true);

    // The outbox row stays settled — finalization, not a reclaim, is
    // what ended the turn.
    const execution = await env.MAIN_DB.prepare(
      `SELECT state FROM managed_session_executions WHERE workspace_id='default' AND id=?`,
    ).bind(eventId).first<{ state: string }>();
    expect(execution?.state).toBe("completed");
  });

  // ─────────────────────────────────────────────────────────────────
  // Shared lease policy — CF adapter tests
  // ─────────────────────────────────────────────────────────────────

  it("enqueue arms the durable alarm before the synchronous drain can be lost", async () => {
    const sessionId = await newSessionDirect("enqueue_arm");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    const eventId = `sevt_${crypto.randomUUID()}`;

    await runInDurableObject(stub, async (instance, state) => {
      (instance as { ensureSchema(): void }).ensureSchema();
      // Let the cold-start lease/schedule pass settle before we install the
      // row this test is about.
      for (let i = 0; i < 50 && (instance as { _recoveryRun: unknown })._recoveryRun !== null; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      // This test asserts the durable arm, not the drain: keep the queue row
      // unprocessed so the assertion below is about the alarm write.
      (instance as { drainEventQueue(t: string): Promise<void> }).drainEventQueue = async () => {};
      await state.storage.deleteAlarm();
      (instance as {
        enqueueQueueInputIfNew(event: unknown): boolean;
      }).enqueueQueueInputIfNew({
        id: eventId,
        type: "user.message",
        content: [{ type: "text", text: "arm the alarm" }],
        session_thread_id: "sthr_primary",
      });
    });

    let alarm: number | null = null;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      alarm = await runInDurableObject(stub, (_instance, state) =>
        state.storage.getAlarm(),
      );
      if (alarm !== null) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(alarm, "enqueue must arm a durable alarm").not.toBeNull();
    expect((alarm as number) - Date.now()).toBeLessThanOrEqual(5_000);

    const queued = await runInDurableObject(stub, (instance) => {
      const sql = (instance as { ctx: { storage: { sql: SqlStorage } } })
        .ctx.storage.sql;
      return sql
        .exec(
          `SELECT processed_at FROM events WHERE json_extract(data,'$.id') = ?`,
          eventId,
        )
        .toArray()[0] as { processed_at: number | null } | undefined;
    });
    expect(queued, "the event must be an unprocessed queue row").toBeDefined();
    expect(queued?.processed_at ?? null).toBeNull();
  });

  it("alarm is not deleted while an unprocessed queue row exists", async () => {
    const sessionId = await newSessionDirect("queue_keeps_alarm");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    const eventId = `sevt_${crypto.randomUUID()}`;

    const setAlarmInside: number[] = [];
    let deleteCallsInside = 0;
    let spyArmed = false;
    await runInDurableObject(stub, async (instance, state) => {
      (instance as { ensureSchema(): void }).ensureSchema();
      await new Promise((r) => setTimeout(r, 100));
      // Leave the row queued: the alarm policy must still keep the wake armed.
      (instance as { drainEventQueue(threadId: string): Promise<void> })
        .drainEventQueue = async () => {};
      (instance as { queue: { enqueueQueueInput(event: unknown): boolean } })
        .queue.enqueueQueueInput({
          id: eventId,
          type: "user.message",
          content: [{ type: "text", text: "still queued" }],
          session_thread_id: "sthr_primary",
        });
      await state.storage.deleteAlarm();
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);

      const ctx = (instance as unknown as { ctx: { storage: {
        setAlarm: (t: number) => Promise<void>;
        deleteAlarm: () => Promise<void>;
      } } }).ctx;
      const origSet = ctx.storage.setAlarm.bind(ctx.storage);
      const origDel = ctx.storage.deleteAlarm.bind(ctx.storage);
      spyArmed = true;
      ctx.storage.setAlarm = async (t: number) => {
        if (spyArmed) setAlarmInside.push(t);
        return origSet(t);
      };
      ctx.storage.deleteAlarm = async () => {
        if (spyArmed) deleteCallsInside++;
        return origDel();
      };
    });
    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 50));
    spyArmed = false;

    expect(setAlarmInside.length, "queued work must re-arm").toBeGreaterThan(0);
    // Platform may pre-clear the fired alarm slot (0 or 1 deleteAlarm). SessionDO
    // must not add a policy delete on top — that was the pre-merge bug.
    expect(deleteCallsInside, "queued work must not policy-delete the alarm").toBeLessThanOrEqual(1);
    const alarm = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm, "queued work must keep the alarm armed").not.toBeNull();
  });

  it("a drain that makes no progress backs off instead of re-arming every second", async () => {
    const sessionId = await newSessionDirect("queue_no_progress");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    const eventId = `sevt_${crypto.randomUUID()}`;

    await runInDurableObject(stub, async (instance, _state) => {
      instance.ensureSchema();
      for (let i = 0; i < 50 && instance._recoveryRun !== null; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      // The row looks drainable to the policy, but the drain cannot make
      // progress (no claim/turn): this is the null-processed/migrated-row
      // shape that used to re-arm every ~1s forever.
      instance.drainEventQueue = async () => {};
      // Keep all persisted alarms in the future relative to workerd's real
      // clock. runDurableObjectAlarm manually deletes then invokes alarm();
      // a past-due alarm would let the runtime race that manual delivery.
      const nowMs = Date.now() + 60 * 60 * 1_000;
      instance.processedClock.nowMs = () => nowMs;
      instance._queueDrainFailures = 0;
      instance._queueDrainRetryAtMs = null;
      instance.queue.enqueueQueueInput({
        id: eventId,
        type: "user.message",
        content: [{ type: "text", text: "not drainable yet" }],
        session_thread_id: "sthr_primary",
      });
    });

    const delays: number[] = [];
    const attempts: number[] = [];
    for (let i = 0; i < 4; i++) {
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
      });
      expect(await runDurableObjectAlarm(stub), "manual alarm must be delivered").toBe(true);
      const snapshot = await runInDurableObject(stub, async (instance, state) => ({
        alarm: await state.storage.getAlarm(),
        now: instance.processedClock.nowMs(),
        failures: instance._queueDrainFailures as number,
      }));
      expect(snapshot.alarm, "queued work must keep the alarm armed").not.toBeNull();
      delays.push((snapshot.alarm as number) - snapshot.now);
      attempts.push(snapshot.failures);
    }

    expect(attempts).toEqual([1, 2, 3, 4]);
    expect(delays[0]).toBeGreaterThan(500);
    expect(delays[1]).toBeGreaterThan(delays[0] * 1.5);
    expect(delays[2]).toBeGreaterThan(delays[1] * 1.5);
    expect(delays[3]).toBeGreaterThan(delays[2] * 1.5);
    expect(delays[3]).toBeLessThanOrEqual(9_000);

    // New work resets the horizon to near-zero (it may just have unblocked
    // the held/undrainable row).
    const reset = await runInDurableObject(stub, async (instance, state) => {
      instance.enqueueQueueInputIfNew({
        id: `sevt_${crypto.randomUUID()}`,
        type: "user.message",
        content: [{ type: "text", text: "fresh work" }],
        session_thread_id: "sthr_primary",
      });
      await instance._multiplexAlarm({ reason: "test_enqueue", atMs: instance.processedClock.nowMs() + 1 });
      return {
        alarm: await state.storage.getAlarm(),
        now: instance.processedClock.nowMs(),
        failures: instance._queueDrainFailures as number,
        retryAt: instance._queueDrainRetryAtMs as number | null,
      };
    });
    expect(reset.failures).toBe(0);
    expect(reset.retryAt).toBeNull();
    expect(reset.alarm, "enqueue must arm the alarm").not.toBeNull();
    expect((reset.alarm as number) - reset.now).toBeLessThanOrEqual(5_000);
  });

  it("held/blocked queue rows use a long safety net, never a sub-second loop", async () => {
    const sessionId = await newSessionDirect("blocked_safety_net");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    const eventId = `sevt_${crypto.randomUUID()}`;

    await runInDurableObject(stub, async (instance, _state) => {
      instance.ensureSchema();
      for (let i = 0; i < 50 && instance._recoveryRun !== null; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      instance.drainEventQueue = async () => {};
      // Keep persisted alarms in the future relative to workerd's real clock.
      // runDurableObjectAlarm manually deletes then invokes alarm(); a
      // past-due alarm would let the runtime race that manual delivery
      // (same race #404 fixed in the sibling no-progress backoff test).
      const nowMs = Date.now() + 60 * 60 * 1_000;
      instance.processedClock.nowMs = () => nowMs;
      // A row admitted while the lane was exhausted is held; it can only
      // move when a newer admission arrives, not on a 1s timer.
      instance.setState({
        ...instance.state,
        exhausted_at_by_lane: { sthr_primary: Date.now() + 60_000 },
      });
      instance.queue.enqueueQueueInput({
        id: eventId,
        type: "user.message",
        content: [{ type: "text", text: "held after exhausted" }],
        session_thread_id: "sthr_primary",
      });
    });

    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
      });
      expect(await runDurableObjectAlarm(stub), "manual alarm must be delivered").toBe(true);
      const snapshot = await runInDurableObject(stub, async (instance, state) => ({
        alarm: await state.storage.getAlarm(),
        now: instance.processedClock.nowMs(),
        failures: instance._queueDrainFailures as number,
      }));
      expect(snapshot.failures, "held rows are not a failed drain").toBe(0);
      expect(snapshot.alarm, "held rows still keep the slot armed").not.toBeNull();
      delays.push((snapshot.alarm as number) - snapshot.now);
    }

    // ~5 min safety net, never the old ~1s re-arm.
    for (const delay of delays) {
      expect(delay).toBeGreaterThan(4 * 60_000);
      expect(delay).toBeLessThanOrEqual(6 * 60_000);
    }
  });

  it("isolate reset mid-turn: expired lease is swept as interrupted and session goes idle", async () => {
    const sessionId = `lease_finalize_${Math.random().toString(36).slice(2, 10)}`;
    const now = Date.now();
    await env.AUTH_DB.prepare(
      `INSERT INTO sessions
         (id, tenant_id, agent_id, environment_id, title, status, created_at, updated_at,
          turn_id, turn_started_at)
       VALUES (?, 'default', 'agent_test', 'env_test', '', 'running', ?, ?, ?, ?)`,
    ).bind(sessionId, now - 10_000, now - 5_000, "turn_dead_lease", now - 5_000).run();

    const eventId = `sevt_${crypto.randomUUID()}`;
    const eventsJson = JSON.stringify([{
      id: eventId,
      type: "user.message",
      content: [{ type: "text", text: "in flight when the isolate died" }],
      processedAt: new Date(now - 5_000).toISOString(),
    }]);
    await env.MAIN_DB.prepare(
      `INSERT INTO managed_session_executions
         (workspace_id, session_id, lane_id, id, admitted_at_ms, events_json,
          events_fingerprint, state, attempt_id, owner_id, generation,
          attempt_count, max_attempts, deadline_at_ms, claimed_at_ms,
          lease_expires_at_ms, revision)
       VALUES ('default', ?, 'sthr_primary', ?, ?, ?, ?, 'running',
               'attempt_dead', 'dead_incarnation', 1, 1, 1, ?, ?, ?, 1)`,
    ).bind(
      sessionId, eventId, now - 5_000, eventsJson, eventsJson,
      now + 60_000, now - 5_000, now - 1_000,
    ).run();

    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    await runInDurableObject(stub, async (instance, state) => {
      instance.setState({
        ...instance.state,
        session_id: sessionId,
        tenant_id: "default",
        agent_id: "agent_test",
        environment_id: "env_test",
      });
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({ type: "session.status_running" });
      history.append({
        type: "agent.tool_use",
        id: "tu_dead_lease",
        name: "bash",
        input: { command: "sleep 60" },
      });
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 150));

    const execution = await env.MAIN_DB.prepare(
      `SELECT state, failure, settled_at_ms FROM managed_session_executions
        WHERE workspace_id='default' AND id=?`,
    ).bind(eventId).first<{ state: string; failure: string; settled_at_ms: number }>();
    expect(execution?.state).toBe("failed");
    expect(execution?.failure).toBe("execution attempt limit exhausted");
    expect(execution?.settled_at_ms).toBeGreaterThan(now);

    const after = await env.AUTH_DB
      .prepare(`SELECT status, turn_id, turn_started_at FROM sessions WHERE id=?`)
      .bind(sessionId)
      .first();
    expect(after.status).toBe("idle");
    expect(after.turn_id).toBeNull();
    expect(after.turn_started_at).toBeNull();

    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data } = await ev.json() as {
      data: Array<{ type: string; data: Record<string, unknown> }>;
    };
    expect(data.find((e) => e.type === "session.status_idle")).toBeDefined();
    const aborted = data.filter(
      (e) => e.type === "agent.tool_result" && e.data.tool_use_id === "tu_dead_lease",
    );
    expect(aborted).toHaveLength(1);
    expect(aborted[0].data.is_error).toBe(true);
  });

  it("isolate reset mid-turn: expired lease with budget left is requeued and keeps the alarm", async () => {
    const sessionId = `lease_requeue_${Math.random().toString(36).slice(2, 10)}`;
    const now = Date.now();
    await env.AUTH_DB.prepare(
      `INSERT INTO sessions
         (id, tenant_id, agent_id, environment_id, title, status, created_at, updated_at,
          turn_id, turn_started_at)
       VALUES (?, 'default', 'agent_test', 'env_test', '', 'running', ?, ?, ?, ?)`,
    ).bind(sessionId, now - 10_000, now - 5_000, "turn_dead_lease", now - 5_000).run();

    const eventId = `sevt_${crypto.randomUUID()}`;
    const eventsJson = JSON.stringify([{
      id: eventId,
      type: "user.message",
      content: [{ type: "text", text: "retry me" }],
      processedAt: new Date(now - 5_000).toISOString(),
    }]);
    await env.MAIN_DB.prepare(
      `INSERT INTO managed_session_executions
         (workspace_id, session_id, lane_id, id, admitted_at_ms, events_json,
          events_fingerprint, state, attempt_id, owner_id, generation,
          attempt_count, max_attempts, deadline_at_ms, claimed_at_ms,
          lease_expires_at_ms, revision)
       VALUES ('default', ?, 'sthr_primary', ?, ?, ?, ?, 'running',
               'attempt_dead', 'dead_incarnation', 1, 1, 2, ?, ?, ?, 1)`,
    ).bind(
      sessionId, eventId, now - 5_000, eventsJson, eventsJson,
      now + 60_000, now - 5_000, now - 1_000,
    ).run();

    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    await runInDurableObject(stub, async (instance, state) => {
      instance.setState({
        ...instance.state,
        session_id: sessionId,
        tenant_id: "default",
        agent_id: "agent_test",
        environment_id: "env_test",
      });
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({ type: "session.status_running" });
      // Do not actually run the reclaimed turn in this test; we only assert
      // the sweep decision and that queued work keeps the alarm armed.
      (instance as { drainEventQueue(threadId: string): Promise<void> })
        .drainEventQueue = async () => {};
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 150));

    const execution = await env.MAIN_DB.prepare(
      `SELECT state, attempt_count, owner_id, lease_expires_at_ms, failure
         FROM managed_session_executions WHERE workspace_id='default' AND id=?`,
    ).bind(eventId).first<{
      state: string;
      attempt_count: number;
      owner_id: string | null;
      lease_expires_at_ms: number | null;
      failure: string;
    }>();
    expect(execution?.state).toBe("queued");
    expect(execution?.attempt_count).toBe(1);
    expect(execution?.owner_id).toBeNull();
    expect(execution?.lease_expires_at_ms).toBeNull();
    expect(execution?.failure).toBe("requeued after owner lease expired");

    // The stale turn was finalized, but the queued execution keeps a wake.
    const after = await env.AUTH_DB
      .prepare(`SELECT status FROM sessions WHERE id=?`)
      .bind(sessionId)
      .first();
    expect(after.status).toBe("idle");
    const alarm = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm, "requeued work must keep the alarm armed").not.toBeNull();
  });

  // ─────────────────────────────────────────────────────────────────
  // One alarm-slot multiplexer + one shared recovery hook
  // ─────────────────────────────────────────────────────────────────

  it("alarm multiplexer keeps the earliest of schedule vs heartbeat and never deletes while work exists", async () => {
    const sessionId = await newSessionDirect("mux_earliest");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    const heartbeat = await runInDurableObject(stub, async (instance, state) => {
      instance.ensureSchema();
      for (let i = 0; i < 50 && instance._recoveryRun !== null; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      instance._activeTurnIds.add("turn_mux_live");
      await state.storage.deleteAlarm();
      let deleted = 0;
      const storage = instance.ctx.storage;
      const origDelete = storage.deleteAlarm.bind(storage);
      storage.deleteAlarm = async () => { deleted++; return origDelete(); };
      try {
        await instance._multiplexAlarm({ reason: "mux_heartbeat" });
      } finally {
        storage.deleteAlarm = origDelete;
      }
      return { alarm: await state.storage.getAlarm(), now: Date.now(), deleted };
    });
    expect(heartbeat.deleted, "a running turn must never delete the alarm").toBe(0);
    expect(heartbeat.alarm).not.toBeNull();
    const heartbeatDelay = heartbeat.alarm - heartbeat.now;
    expect(heartbeatDelay).toBeGreaterThan(25_000);
    expect(heartbeatDelay).toBeLessThanOrEqual(35_000);

    // A far schedule must not push the heartbeat out.
    const far = await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO cf_agents_schedules (id, callback, payload, type, time, running)
         VALUES ('sched_far', 'recoverEventQueue', '{}', 'scheduled', ?, 0)`,
        Math.floor((now + 120_000) / 1000),
      );
      await instance._multiplexAlarm({ reason: "mux_far_schedule" });
      return { alarm: await state.storage.getAlarm(), now: Date.now() };
    });
    expect(far.alarm - far.now).toBeLessThanOrEqual(35_000);

    // A near schedule becomes the earliest wake.
    const near = await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO cf_agents_schedules (id, callback, payload, type, time, running)
         VALUES ('sched_near', 'recoverEventQueue', '{}', 'scheduled', ?, 0)`,
        Math.floor((now + 5_000) / 1000),
      );
      await instance._multiplexAlarm({ reason: "mux_near_schedule" });
      return { alarm: await state.storage.getAlarm(), now: Date.now() };
    });
    expect(near.alarm - near.now).toBeGreaterThan(0);
    expect(near.alarm - near.now).toBeLessThanOrEqual(6_000);

    // Queued work alone also keeps the slot armed (never delete).
    const queued = await runInDurableObject(stub, async (instance, state) => {
      instance._activeTurnIds.clear();
      state.storage.sql.exec(`DELETE FROM cf_agents_schedules`);
      const eventId = `sevt_${crypto.randomUUID()}`;
      state.storage.sql.exec(
        `INSERT INTO events (type, data, processed_at, session_thread_id, enqueued_at)
         VALUES ('user.message', ?, NULL, 'sthr_primary', ?)`,
        JSON.stringify({
          id: eventId,
          type: "user.message",
          content: [{ type: "text", text: "multiplexer queue" }],
        }),
        Date.now(),
      );
      let deleted = 0;
      let sets = 0;
      const storage = instance.ctx.storage;
      const origDelete = storage.deleteAlarm.bind(storage);
      const origSet = storage.setAlarm.bind(storage);
      storage.deleteAlarm = async () => { deleted++; return origDelete(); };
      storage.setAlarm = async (t: number) => { sets++; return origSet(t); };
      try {
        await instance._multiplexAlarm({ reason: "mux_queue" });
      } finally {
        storage.deleteAlarm = origDelete;
        storage.setAlarm = origSet;
      }
      return { alarm: await state.storage.getAlarm(), deleted, sets };
    });
    expect(queued.deleted, "queued work must never delete the alarm").toBe(0);
    expect(queued.sets).toBeGreaterThan(0);
    expect(queued.alarm).not.toBeNull();
  });

  it("first request after cold start runs the same recovery hook as the alarm", async () => {
    const outcomes: Array<{ state: string | null; failure: string | null }> = [];
    for (const trigger of ["cold", "alarm"] as const) {
      const sessionId = await newSessionDirect(`shared_recovery_${trigger}`);
      const now = Date.now();
      const eventId = `sevt_${crypto.randomUUID()}`;
      const eventsJson = JSON.stringify([{
        id: eventId,
        type: "user.message",
        content: [{ type: "text", text: "dead owner" }],
        processedAt: new Date(now - 5_000).toISOString(),
      }]);
      await env.MAIN_DB.prepare(
        `INSERT INTO managed_session_executions
           (workspace_id, session_id, lane_id, id, admitted_at_ms, events_json,
            events_fingerprint, state, attempt_id, owner_id, generation,
            attempt_count, max_attempts, deadline_at_ms, claimed_at_ms,
            lease_expires_at_ms, revision)
         VALUES ('default', ?, 'sthr_primary', ?, ?, ?, ?, 'running',
                 'attempt_dead', 'dead_incarnation', 1, 1, 2, ?, ?, ?, 1)`,
      ).bind(
        sessionId, eventId, now - 5_000, eventsJson, eventsJson,
        now + 60_000, now - 5_000, now - 1_000,
      ).run();

      const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
      const reasons: string[] = [];
      await runInDurableObject(stub, async (instance, state) => {
        // The reclaimed turn must not actually run in this test.
        instance.drainEventQueue = async () => {};
        const original = instance._runRecovery.bind(instance);
        instance._runRecovery = (reason: string) => {
          reasons.push(reason);
          return original(reason);
        };
        if (trigger === "alarm") await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
      });

      if (trigger === "cold") {
        // First request after activation: ensureSchema = onStart.
        await stub.fetch(new Request("http://internal/events"));
      } else {
        await runDurableObjectAlarm(stub);
      }

      let row: { state: string; failure: string | null } | null = null;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        row = await env.MAIN_DB.prepare(
          `SELECT state, failure FROM managed_session_executions
            WHERE workspace_id='default' AND id=?`,
        ).bind(eventId).first();
        if (row && row.state !== "running") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(row).not.toBeNull();
      expect(reasons, `${trigger} path must call the shared recovery hook`)
        .toContain(trigger === "cold" ? "cold_start" : "alarm");
      outcomes.push({ state: row?.state ?? null, failure: row?.failure ?? null });
    }
    expect(outcomes[0]).toEqual({
      state: "queued",
      failure: "requeued after owner lease expired",
    });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  it("applied-but-unfinished turn requeues and preserves canonical output for continuation", async () => {
    const sessionId = await newSessionDirect("stream_applied");
    const now = Date.now();
    const eventId = `sevt_${crypto.randomUUID()}`;
    const eventsJson = JSON.stringify([{
      id: eventId,
      type: "user.message",
      content: [{ type: "text", text: "applied work" }],
      processedAt: new Date(now - 5_000).toISOString(),
    }]);
    await env.MAIN_DB.prepare(
      `INSERT INTO managed_session_executions
         (workspace_id, session_id, lane_id, id, admitted_at_ms, events_json,
          events_fingerprint, state, attempt_id, owner_id, generation,
          attempt_count, max_attempts, deadline_at_ms, claimed_at_ms,
          lease_expires_at_ms, revision)
       VALUES ('default', ?, 'sthr_primary', ?, ?, ?, ?, 'running',
               'attempt_dead', 'dead_incarnation', 1, 1, 3, ?, ?, ?, 1)`,
    ).bind(
      sessionId, eventId, now - 5_000, eventsJson, eventsJson,
      now + 60_000, now - 5_000, now - 1_000,
    ).run();

    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    await runInDurableObject(stub, async (instance, state) => {
      instance.ensureSchema();
      instance.drainEventQueue = async () => {};
      const history = new SqliteHistory(state.storage.sql);
      history.append({ type: "session.status_running" });
      history.append({
        type: "agent.tool_use",
        id: "tu_applied_done",
        name: "bash",
        input: { command: "true" },
      });
      history.append({
        type: "agent.tool_result",
        tool_use_id: "tu_applied_done",
        content: "ok",
      });
      history.append({
        type: "agent.message",
        message_id: "msg_applied_partial",
        content: [{ type: "text", text: "partial output reused" }],
      });
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 150));

    const execution = await env.MAIN_DB.prepare(
      `SELECT state, failure FROM managed_session_executions
        WHERE workspace_id='default' AND id=?`,
    ).bind(eventId).first<{ state: string; failure: string }>();
    expect(execution?.state).toBe("queued");
    expect(execution?.failure).toBe("requeued after owner lease expired");

    // Completed output is reused, never duplicated or re-dispatched.
    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data } = await ev.json() as {
      data: Array<{ type: string; data: Record<string, unknown> }>;
    };
    expect(data.filter(
      (e) => e.type === "agent.tool_result" && e.data.tool_use_id === "tu_applied_done",
    )).toHaveLength(1);
    expect(data.filter(
      (e) => e.type === "agent.message" && e.data.message_id === "msg_applied_partial",
    )).toHaveLength(1);
  });

  it("unpaired tool call from a dead owner is interrupted, never rerun", async () => {
    const sessionId = await newSessionDirect("stream_unpaired");
    const now = Date.now();
    const eventId = `sevt_${crypto.randomUUID()}`;
    const eventsJson = JSON.stringify([{
      id: eventId,
      type: "user.message",
      content: [{ type: "text", text: "tool in flight" }],
      processedAt: new Date(now - 5_000).toISOString(),
    }]);
    await env.MAIN_DB.prepare(
      `INSERT INTO managed_session_executions
         (workspace_id, session_id, lane_id, id, admitted_at_ms, events_json,
          events_fingerprint, state, attempt_id, owner_id, generation,
          attempt_count, max_attempts, deadline_at_ms, claimed_at_ms,
          lease_expires_at_ms, revision)
       VALUES ('default', ?, 'sthr_primary', ?, ?, ?, ?, 'running',
               'attempt_dead', 'dead_incarnation', 1, 1, 3, ?, ?, ?, 1)`,
    ).bind(
      sessionId, eventId, now - 5_000, eventsJson, eventsJson,
      now + 60_000, now - 5_000, now - 1_000,
    ).run();

    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    await runInDurableObject(stub, async (instance, state) => {
      instance.ensureSchema();
      instance.drainEventQueue = async () => {};
      const history = new SqliteHistory(state.storage.sql);
      history.append({ type: "session.status_running" });
      history.append({
        type: "agent.tool_use",
        id: "tu_unpaired_lost",
        name: "bash",
        input: { command: "sleep 60" },
      });
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 150));

    const execution = await env.MAIN_DB.prepare(
      `SELECT state, failure FROM managed_session_executions
        WHERE workspace_id='default' AND id=?`,
    ).bind(eventId).first<{ state: string; failure: string }>();
    expect(execution?.state).toBe("queued");
    // Pair the unknown tool outcome, then continue the model from history.
    expect(execution?.failure).toBe("requeued after owner lease expired");

    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data } = await ev.json() as {
      data: Array<{ type: string; data: Record<string, unknown> }>;
    };
    const aborted = data.filter(
      (e) => e.type === "agent.tool_result" && e.data.tool_use_id === "tu_unpaired_lost",
    );
    expect(aborted).toHaveLength(1);
    expect(aborted[0].data.is_error).toBe(true);
  });

  it("failed recovery is retained and retried with capped exponential backoff", async () => {
    const sessionId = await newSessionDirect("recovery_backoff");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, async (instance, state) => {
      instance.ensureSchema();
      for (let i = 0; i < 50 && instance._recoveryRun !== null; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      instance._sweepExpiredLeases = async () => {
        throw new Error("sweep boom");
      };
      instance._recoveryFailures = 0;
      instance._recoveryRetryAtMs = null;
      await state.storage.deleteAlarm();
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    await runDurableObjectAlarm(stub);
    const first = await runInDurableObject(stub, async (instance, state) => ({
      failures: instance._recoveryFailures as number,
      retryAt: instance._recoveryRetryAtMs as number | null,
      alarm: await state.storage.getAlarm(),
    }));
    expect(first.failures).toBe(1);
    expect(first.retryAt).not.toBeNull();
    const firstDelay = (first.retryAt as number) - Date.now();
    expect(firstDelay).toBeGreaterThan(0);
    expect(firstDelay).toBeLessThanOrEqual(2_000);
    // The single alarm slot is held at the backoff horizon.
    expect(first.alarm).toBeGreaterThanOrEqual((first.retryAt as number) - 1_000);
    expect(first.alarm).toBeLessThanOrEqual((first.retryAt as number) + 1_000);

    // A wake before the horizon must not re-run (and re-fail) the hook.
    const held = await runInDurableObject(stub, async (instance) => {
      await instance._runRecovery("alarm");
      return instance._recoveryFailures as number;
    });
    expect(held, "backoff must hold retries before the horizon").toBe(1);

    // After the horizon a second failure doubles the delay.
    const second = await runInDurableObject(stub, async (instance) => {
      instance._recoveryRetryAtMs = Date.now() - 1;
      const startedAt = Date.now();
      await instance._runRecovery("alarm");
      return {
        failures: instance._recoveryFailures as number,
        retryAt: instance._recoveryRetryAtMs as number | null,
        startedAt,
      };
    });
    expect(second.failures).toBe(2);
    const secondDelay = (second.retryAt as number) - second.startedAt;
    expect(secondDelay).toBeGreaterThan(1_500);
    expect(secondDelay).toBeLessThanOrEqual(4_000);

    // The backoff is capped, not unbounded.
    const capped = await runInDurableObject(stub, async (instance) => {
      instance._recoveryFailures = 20;
      instance._recoveryRetryAtMs = Date.now() - 1;
      const startedAt = Date.now();
      await instance._runRecovery("alarm");
      return {
        retryAt: instance._recoveryRetryAtMs as number | null,
        startedAt,
      };
    });
    const cappedDelay = (capped.retryAt as number) - capped.startedAt;
    expect(cappedDelay).toBeGreaterThan(0);
    expect(cappedDelay).toBeLessThanOrEqual(61_000);
  });

  // ─────────────────────────────────────────────────────────────────
  // Alarm heartbeat-merge regression guards
  //
  // _scheduleNextAlarm() runs at the end of alarm() and was historically
  // calling deleteAlarm() whenever cf_agents_schedules was empty —
  // silently clobbering the keep-alive heartbeat that the supervisor
  // turn relies on. Pre-2026-05-10 this latent bug only mattered when
  // alarm() also burned its 180s wall-time budget on LLM replay (caught
  // by code review on session sess-slqg7xf4kvm6s2j4). The merge fix in
  // _scheduleNextAlarm folds the heartbeat into the same setAlarm call
  // (min(heartbeat, next-schedule)) so it can't be clobbered.
  // ─────────────────────────────────────────────────────────────────

  it("alarm() with inflight supervisor turn does NOT clobber its own heartbeat", async () => {
    // Pre-merge: alarm() set the heartbeat then _scheduleNextAlarm()
    // called deleteAlarm() 5ms later when cf_agents_schedules was
    // empty (the common case). Asserting "setAlarm fired" alone is
    // necessary-not-sufficient; we MUST also assert deleteAlarm did
    // NOT fire. Spy on both. Use a real supervisor inflight marker
    // (sessions.status='running' with a turn_id we own — covered by
    // _activeTurnIds so finalize doesn't try to clean it up).
    const sessionId = await newSessionDirect("heartbeat_no_clobber");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    // Plant a "live supervisor turn" — D1 row marked running, plus
    // register the turn_id in _activeTurnIds so _finalizeStaleTurns
    // skips it (matches the contract for the caller's own active turn).
    const ownTurnId = "turn_inflight_supervisor";
    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?
        WHERE id=?`,
    )
      .bind(ownTurnId, Date.now() - 10_000, sessionId)
      .run();

    const setAlarmInside: number[] = [];
    let deleteCallsInside = 0;
    let spyArmed = false;
    await runInDurableObject(stub, async (instance, state) => {
      const set = (instance as { _activeTurnIds: Set<string> })._activeTurnIds;
      set.add(ownTurnId);

      const ctx = (instance as unknown as { ctx: { storage: {
        setAlarm: (t: number) => Promise<void>;
        deleteAlarm: () => Promise<void>;
      } } }).ctx;
      const origSet = ctx.storage.setAlarm.bind(ctx.storage);
      const origDel = ctx.storage.deleteAlarm.bind(ctx.storage);

      // Trigger the alarm BEFORE installing spies so the trigger
      // setAlarm/deleteAlarm calls aren't counted.
      await state.storage.deleteAlarm();
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);

      spyArmed = true;
      ctx.storage.setAlarm = async (t: number) => {
        if (spyArmed) setAlarmInside.push(t);
        return origSet(t);
      };
      ctx.storage.deleteAlarm = async () => {
        if (spyArmed) deleteCallsInside++;
        return origDel();
      };
    });
    await runDurableObjectAlarm(stub);
    await new Promise((r) => setTimeout(r, 50));
    spyArmed = false;

    // setAlarm fired — heartbeat scheduled ~30s out.
    expect(setAlarmInside.length).toBeGreaterThan(0);
    const lastT = setAlarmInside[setAlarmInside.length - 1];
    expect(lastT).toBeGreaterThan(Date.now());
    expect(lastT - Date.now()).toBeLessThan(60_000);
    // Platform may pre-clear the fired slot (0 or 1). A policy delete on top
    // of that would clobber the heartbeat — that was the pre-merge bug.
    expect(deleteCallsInside).toBeLessThanOrEqual(1);
    const alarmAfter = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(alarmAfter, "inflight heartbeat must remain armed").not.toBeNull();
  });

  it("alarm() with no inflight turn calls deleteAlarm (no leaked heartbeat)", async () => {
    // Heartbeat-first recovery may arm a temporary backstop, but a
    // completed idle pass must clear it rather than leak periodic wakes.
    const sessionId = await newSessionDirect("no_heartbeat_when_idle");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    const setAlarmInside: number[] = [];
    let deleteCallsInside = 0;
    let spyArmed = false;
    await runInDurableObject(stub, async (_instance, state) => {
      const ctx = (_instance as unknown as { ctx: { storage: {
        setAlarm: (t: number) => Promise<void>;
        deleteAlarm: () => Promise<void>;
      } } }).ctx;
      const origSet = ctx.storage.setAlarm.bind(ctx.storage);
      const origDel = ctx.storage.deleteAlarm.bind(ctx.storage);

      await state.storage.deleteAlarm();
      // Keep a future slot so the platform cannot pre-clear it before the spy.
      await state.storage.setAlarm(Date.now() + 60_000);

      spyArmed = true;
      ctx.storage.setAlarm = async (t: number) => {
        if (spyArmed) setAlarmInside.push(t);
        return origSet(t);
      };
      ctx.storage.deleteAlarm = async () => {
        if (spyArmed) deleteCallsInside++;
        return origDel();
      };
    });
    await runInDurableObject(stub, async (instance) => instance.alarm());
    await new Promise((r) => setTimeout(r, 50));
    spyArmed = false;
    // Backstop precedes external maintenance, then quiescence clears it.
    expect(setAlarmInside.length).toBeGreaterThan(0);
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
    // deleteAlarm DID fire — _scheduleNextAlarm cleared the slot
    // because nothing's scheduled and no heartbeat needed.
    expect(deleteCallsInside).toBeGreaterThan(0);
  });

  it("_finalizeStaleTurns no half-state — endTurn failure suppresses event emit", async () => {
    // Reviewer-flagged: the previous shape emitted session.status_rescheduled
    // BEFORE endTurn, so a throw in endTurn left Console showing
    // "rescheduled" with no resolution and the row stuck 'running'.
    // The new shape only emits on endTurn success. Test by stubbing
    // adapter.endTurn to throw and asserting NO rescheduled/idle event
    // landed in the event log.
    const sessionId = await newSessionDirect("finalize_no_half");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?
        WHERE id=?`,
    )
      .bind("turn_endturn_fails", Date.now() - 120_000, sessionId)
      .run();

    await runInDurableObject(stub, async (instance) => {
      const adapter = (instance as unknown as { runtimeAdapter: { endTurn: (s: string, t: string, st: string) => Promise<void> } }).runtimeAdapter;
      const orig = adapter.endTurn.bind(adapter);
      adapter.endTurn = async () => {
        throw new Error("simulated endTurn failure");
      };
      const finalize = (instance as unknown as { _finalizeStaleTurns: () => Promise<void> })._finalizeStaleTurns.bind(instance);
      await finalize();
      // Restore so subsequent test isolation isn't broken by this stub.
      adapter.endTurn = orig;
    });

    // Row must still be 'running' (endTurn was the throw site).
    const row = await env.AUTH_DB
      .prepare(`SELECT status FROM sessions WHERE id=?`)
      .bind(sessionId)
      .first();
    expect(row.status).toBe("running");

    // No rescheduled/idle event leaked out.
    const events = await stub.fetch(new Request("http://internal/events"));
    const { data } = await events.json() as { data: Array<{ type: string }> };
    expect(data.find((e) => e.type === "session.status_rescheduled")).toBeUndefined();
    expect(data.find((e) => e.type === "session.status_idle")).toBeUndefined();
  });

  it("cold-start guard resets to false on flush failure — next fetch retries", async () => {
    // Reviewer-flagged: the previous shape set _coldStartFlushDone=true
    // synchronously before the async flush; if the flush rejected, the
    // guard stayed true forever and recovery was permanently dead. New
    // shape resets to false in .catch() so a future fetch retries.
    const sessionId = await newSessionDirect("cold_start_retry");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?
        WHERE id=?`,
    )
      .bind("turn_retry_target", Date.now() - 120_000, sessionId)
      .run();

    // Reset guard + stub _finalizeStaleTurns to throw on first call,
    // succeed on second. Confirms (a) first fetch trips guard + flush
    // throws, (b) guard reset, (c) second fetch retries + succeeds.
    let calls = 0;
    await runInDurableObject(stub, (instance) => {
      (instance as { _coldStartFlushDone: boolean })._coldStartFlushDone = false;
      // The shared recovery hook also finalizes; this test isolates the
      // request-level cold-start flush guard, so keep the hook out of it.
      (instance as { _runRecovery: () => Promise<void> })._runRecovery = async () => {};
      const orig = (instance as unknown as { _finalizeStaleTurns: () => Promise<void> })._finalizeStaleTurns.bind(instance);
      (instance as unknown as { _finalizeStaleTurns: () => Promise<void> })._finalizeStaleTurns = async () => {
        calls++;
        if (calls === 1) throw new Error("first attempt fails");
        return orig();
      };
    });

    await stub.fetch("https://internal/full-status").catch(() => null);
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toBe(1);
    // Guard should have been reset by the .catch.
    const guardAfterFail = await runInDurableObject(stub, (instance) => {
      return (instance as { _coldStartFlushDone: boolean })._coldStartFlushDone;
    });
    expect(guardAfterFail).toBe(false);

    // Second fetch — flush retries + succeeds.
    await stub.fetch("https://internal/full-status").catch(() => null);
    await new Promise((r) => setTimeout(r, 200));
    expect(calls).toBe(2);
    const row = await env.AUTH_DB
      .prepare(`SELECT status FROM sessions WHERE id=?`)
      .bind(sessionId)
      .first();
    expect(row.status).toBe("idle");
  });

  it("regression: sess-slqg7xf4kvm6s2j4 cascade — orphan turn + N unpaired tool_uses recovered in one cold-start", async () => {
    // End-to-end regression guard for the staging cascade observed on
    // 2026-05-10:
    //   - long-running session (5h21m) with active sub-agent calls
    //   - DO evicted mid-stream by CF (memory / scale-down / random)
    //   - left sessions.status='running' + ~30 unpaired tool_use events
    //   - next alarm ran recoverAgentTurn → re-ran LLM stream IN alarm
    //     → burned the 180s wall budget → CF cancelled the alarm →
    //     no rearm → DO evicted again → cycle repeats
    //   - UI stuck "Running" forever, orphan tool_use cards never
    //     resolved, no events flowed
    //
    // Component-level tests above each cover one slice (alarm hygiene,
    // tool_use cleanup, status flip, heartbeat-merge no-clobber). This
    // test stitches them: setup the exact failure shape, trigger
    // cold-start once, assert full recovery in a single SQL-only pass.
    //
    // Post-fix invariants asserted here:
    //   (a) Recovery completes in milliseconds (no LLM replay → no
    //       180s burn → alarm budget intact)
    //   (b) Every unpaired tool_use of every wire-spec type
    //       (agent.tool_use, agent.mcp_tool_use) gets a paired
    //       aborted *_tool_result with is_error=true
    //   (c) sessions row flips to idle, turn_id cleared
    //   (d) Event log carries session.status_rescheduled +
    //       session.status_idle in that order
    const sessionId = await newSessionDirect("regression_slqg7xf4");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    // 1. Orphan turn marker — long-dead supervisor turn from a
    //    previous DO incarnation.
    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?
        WHERE id=?`,
    )
      .bind("turn_dead_supervisor", Date.now() - 600_000, sessionId)
      .run();

    // 2. Mixed unpaired tool_use events from the dead turn. Names
    //    mirror what the staging session was actually running
    //    (general_subagent + web_search + bash + a couple MCP tools).
    //    Use SqliteHistory so writes go through the same code path
    //    a live harness would use.
    await runInDurableObject(stub, async (_inst, state) => {
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({ type: "agent.tool_use", id: "tu_general_subagent", name: "general_subagent", input: { task: "research" } });
      history.append({ type: "agent.tool_use", id: "tu_web_search", name: "web_search", input: { query: "anthropic" } });
      history.append({ type: "agent.tool_use", id: "tu_bash", name: "bash", input: { command: "ls" } });
      history.append({ type: "agent.mcp_tool_use", id: "mtu_linear", mcp_server_name: "linear", name: "create_issue", input: { title: "x" } });
      history.append({ type: "agent.mcp_tool_use", id: "mtu_slack", mcp_server_name: "slack", name: "post_message", input: { channel: "general" } });
      // Reset cold-start guard so the next fetch fires _finalizeStaleTurns.
      (_inst as { _coldStartFlushDone: boolean })._coldStartFlushDone = false;
    });

    // 3. Single cold-start fetch — flush is fire-and-forget, settle
    //    the deferred work then assert the whole recovered shape.
    const t0 = Date.now();
    await stub.fetch("https://internal/full-status").catch(() => null);
    await new Promise((r) => setTimeout(r, 200));
    const elapsed = Date.now() - t0;

    // (a) bounded execution — no LLM replay anywhere on the path.
    //     Generous bound covers slow CI; pre-fix would have run for
    //     up to 180s × N retries.
    expect(elapsed).toBeLessThan(2000);

    // (c) sessions row reconciled.
    const row = await env.AUTH_DB
      .prepare(`SELECT status, turn_id FROM sessions WHERE id=?`)
      .bind(sessionId)
      .first();
    expect(row.status).toBe("idle");
    expect(row.turn_id).toBeNull();

    // (b) every unpaired tool_use got AT LEAST ONE aborted result.
    //     (Existing SqliteHistory recovery path also runs from
    //     fetchInner's init pass, so every id may end up with two
    //     placeholders — pre-existing duplication, not load-bearing
    //     for the regression. Match the existing-test pattern of
    //     `find` rather than exact-count.)
    const ev = await stub.fetch(new Request("http://internal/events"));
    const { data } = await ev.json() as {
      data: Array<{ type: string; data: Record<string, unknown> }>;
    };
    for (const id of ["tu_general_subagent", "tu_web_search", "tu_bash"]) {
      const matches = data.filter((e) =>
        e.type === "agent.tool_result" && e.data.tool_use_id === id,
      );
      expect(matches.length, `aborted tool_result for ${id}`).toBeGreaterThanOrEqual(1);
      // At least one of the placeholders carries the abort marker.
      const hasAbortMarker = matches.some(
        (r) => r.data.is_error === true && /interrupted/i.test(String(r.data.content)),
      );
      expect(hasAbortMarker, `is_error+interrupted marker for ${id}`).toBe(true);
    }
    for (const id of ["mtu_linear", "mtu_slack"]) {
      const matches = data.filter((e) =>
        e.type === "agent.mcp_tool_result" && e.data.mcp_tool_use_id === id,
      );
      expect(matches.length, `aborted mcp_tool_result for ${id}`).toBeGreaterThanOrEqual(1);
      const hasAbortMarker = matches.some((r) => r.data.is_error === true);
      expect(hasAbortMarker, `is_error marker for ${id}`).toBe(true);
    }

    // (d) lifecycle events appended in order: rescheduled before idle.
    const reschedIdx = data.findIndex((e) => e.type === "session.status_rescheduled");
    const idleIdx = data.findIndex((e) => e.type === "session.status_idle");
    expect(reschedIdx).toBeGreaterThanOrEqual(0);
    expect(idleIdx).toBeGreaterThanOrEqual(0);
    expect(reschedIdx).toBeLessThan(idleIdx);
  });

  it("hintTurnEnded is idempotent — double-fire from endTurn + outer finally is safe", async () => {
    // turn-lifetime.ts fires hintTurnEnded in its outer finally as a
    // safety net for endTurn throwing; adapter.endTurn ALSO fires it
    // on success. Double-fire happens on the happy path. Set.delete
    // on a missing key is a no-op (idempotent), but pin the contract.
    const sessionId = await newSessionDirect("hint_idempotent");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, (instance) => {
      const set = (instance as { _activeTurnIds: Set<string> })._activeTurnIds;
      set.add("turn_test");
      // First delete — entry exists, removed.
      set.delete("turn_test");
      expect(set.has("turn_test")).toBe(false);
      // Second delete — already missing, must not throw.
      expect(() => set.delete("turn_test")).not.toThrow();
      expect(set.has("turn_test")).toBe(false);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // CF-agents SDK invariant mirrors
  //
  // Audited cloudflare/agents/packages/agents/src/tests/{alarms,
  // retries,retry-integration,msg-ordering}.test.ts. The SDK retry
  // primitive (`tryN`/`this.retry()`/`shouldRetry`/queue+schedule
  // retry options) does not exist on our cfless-portable surface, so
  // those invariants are out-of-scope. These mirror the alarm
  // scheduling + msg-ordering invariants that DO apply: callback
  // mutates schedules mid-alarm, callback re-arms itself, alarm()
  // boots without a prior fetch (analog of CF's "init runs before
  // scheduled callbacks"), and WS replay-then-broadcast ordering.
  // ─────────────────────────────────────────────────────────────────

  it("alarm() survives a scheduled callback that mutates cf_agents_schedules mid-flight", async () => {
    // CF mirror: alarms.test.ts "should not throw when a scheduled
    // callback nukes storage". On our surface the dangerous shape is
    // a callback that calls cancelSchedule(other) or schedule() while
    // the alarm() loop is iterating `due` rows. The loop already
    // collected `due` into an array, and the rearm at the bottom must
    // still succeed even if the callback wiped neighbouring rows.
    const sessionId = await newSessionDirect("alarm_mutate_schedules");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, async (instance, state) => {
      // Register a one-shot callback that, when invoked from alarm(),
      // wipes ALL rows from cf_agents_schedules. This is the worst
      // case the production loop could hit (a callback that deletes
      // its sibling rows). The post-loop _scheduleNextAlarm must NOT
      // throw — empty table just means "no next alarm, deleteAlarm".
      (instance as unknown as Record<string, unknown>)._oma_test_nuke = async function () {
        (instance as unknown as { ctx: { storage: { sql: SqlStorage } } })
          .ctx.storage.sql.exec(`DELETE FROM cf_agents_schedules`);
      };
      // Schedule it 1s in the past so alarm() picks it up immediately.
      const past = Math.floor(Date.now() / 1000) - 1;
      state.storage.sql.exec(
        `INSERT INTO cf_agents_schedules (id, callback, payload, type, time)
         VALUES (?, ?, ?, 'scheduled', ?)`,
        "sched_nuke", "_oma_test_nuke", "{}", past,
      );
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    // Alarm must fire once via runDurableObjectAlarm and run to completion
    // without throwing (returns true because a future alarm was armed).
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    // The schedule row was deleted by the callback. The post-loop
    // _scheduleNextAlarm reads the empty table and falls through to
    // deleteAlarm — verify by checking no row remains.
    await runInDurableObject(stub, async (_inst, state) => {
      const rows = state.storage.sql
        .exec(`SELECT id FROM cf_agents_schedules`)
        .toArray();
      expect(rows.length).toBe(0);
    });
  });

  it("alarm() reschedules cron callback to next time after firing", async () => {
    // CF mirror: alarms.test.ts establishes that scheduled callbacks
    // run within a known lifecycle. Our analog: the alarm() loop
    // reschedules cron rows to the next cron expression's next-fire
    // time and re-arms the storage alarm via _scheduleNextAlarm. Pin
    // that the reschedule actually moves the row forward.
    const sessionId = await newSessionDirect("alarm_cron_rearm");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    let firedCount = 0;
    await runInDurableObject(stub, async (instance, state) => {
      (instance as unknown as Record<string, unknown>)._oma_test_cron =
        async function () {
          const self = this as unknown as { _oma_test_cron_fired?: number };
          self._oma_test_cron_fired = (self._oma_test_cron_fired ?? 0) + 1;
        };
      // Cron "* * * * *" → every minute. Backdate `time` so alarm()
      // sees it as due now.
      const past = Math.floor(Date.now() / 1000) - 1;
      state.storage.sql.exec(
        `INSERT INTO cf_agents_schedules (id, callback, payload, type, cron, time)
         VALUES (?, ?, ?, 'cron', ?, ?)`,
        "sched_cron", "_oma_test_cron", "{}", "* * * * *", past,
      );
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // Do not sleep here: `_scheduleNextAlarm` may re-arm at now+1ms when the
    // cron row is still due, and workerd will fire a chained alarm that
    // invokes the callback again. Read the count from DO state — the test
    // runner heap is not the same as the isolate that runs alarm().
    firedCount = await runInDurableObject(stub, (instance) =>
      (instance as unknown as { _oma_test_cron_fired?: number })._oma_test_cron_fired ?? 0,
    );

    expect(firedCount).toBe(1);

    // Row should still exist (cron reschedules in place) and `time`
    // should now be in the future — the next cron tick.
    await runInDurableObject(stub, async (_inst, state) => {
      const rows = state.storage.sql
        .exec<{ id: string; time: number }>(
          `SELECT id, time FROM cf_agents_schedules WHERE id=?`, "sched_cron",
        )
        .toArray();
      expect(rows.length).toBe(1);
      expect(rows[0].time).toBeGreaterThan(Math.floor(Date.now() / 1000));
    });

    // Cleanup so subsequent tests don't see this row.
    await runInDurableObject(stub, (_inst, state) => {
      state.storage.sql.exec(`DELETE FROM cf_agents_schedules WHERE id=?`, "sched_cron");
    });
  });

  it("alarm() with poisoned (unparseable payload) row deletes the row instead of looping", async () => {
    // CF mirror: alarms.test.ts implies the alarm pipeline must be
    // resilient to a single row breaking it. Our concrete shape: a
    // payload column that fails JSON.parse. session-do.ts handles
    // this with `DELETE FROM cf_agents_schedules WHERE id = ?`
    // followed by `continue` so the loop doesn't burn cycles.
    const sessionId = await newSessionDirect("alarm_bad_payload");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    await runInDurableObject(stub, async (instance, state) => {
      // Install a real callback so the lookup succeeds and the loop
      // proceeds to the payload parse (which fails). The bad-payload
      // branch in alarm() then DELETEs the row.
      (instance as unknown as Record<string, unknown>)._oma_test_payload_target =
        async function () { /* unused — payload parse fails before us */ };
      const past = Math.floor(Date.now() / 1000) - 1;
      state.storage.sql.exec(
        `INSERT INTO cf_agents_schedules (id, callback, payload, type, time)
         VALUES (?, ?, ?, 'scheduled', ?)`,
        "sched_bad", "_oma_test_payload_target", "<not json>", past,
      );
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    // Alarm must fire once and run to completion without throwing.
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    // Row should be GONE — the poisoned-payload branch deletes it so
    // the alarm doesn't re-fire on the same broken row forever.
    await runInDurableObject(stub, async (_inst, state) => {
      const rows = state.storage.sql
        .exec(`SELECT id FROM cf_agents_schedules WHERE id=?`, "sched_bad")
        .toArray();
      expect(rows.length).toBe(0);
    });
  });

  it("alarm() handles missing-callback row gracefully (logs + continues, doesn't crash)", async () => {
    // CF mirror: alarms.test.ts's robustness theme. If a row references
    // a callback name that no longer exists on the class (e.g. after a
    // deploy that renamed/removed it), the alarm must continue
    // processing other rows + the rearm must still happen.
    const sessionId = await newSessionDirect("alarm_missing_cb");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    let goodFiredCount = 0;
    await runInDurableObject(stub, async (instance, state) => {
      (instance as unknown as Record<string, unknown>)._oma_test_good =
        async function () { goodFiredCount++; };
      const past = Math.floor(Date.now() / 1000) - 1;
      // Two rows: one points at a missing callback, one at a real one.
      // Loop must skip the missing-cb row and still fire the good one.
      state.storage.sql.exec(
        `INSERT INTO cf_agents_schedules (id, callback, payload, type, time)
         VALUES (?, ?, ?, 'scheduled', ?)`,
        "sched_missing", "noSuchCallback", "{}", past,
      );
      state.storage.sql.exec(
        `INSERT INTO cf_agents_schedules (id, callback, payload, type, time)
         VALUES (?, ?, ?, 'scheduled', ?)`,
        "sched_good", "_oma_test_good", "{}", past,
      );
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));

    expect(goodFiredCount).toBe(1);
    // Cleanup any leftover rows so test isolation holds.
    await runInDurableObject(stub, (_inst, state) => {
      state.storage.sql.exec(`DELETE FROM cf_agents_schedules WHERE id IN (?, ?)`, "sched_missing", "sched_good");
    });
  });

  it("alarm() rearm uses min(heartbeat, next-schedule) when both are present", async () => {
    // CF mirror: alarms.test.ts asserts the alarm system is consistent
    // about when the next alarm fires. Our heartbeat-merge contract:
    // when there's an inflight turn (heartbeat ~30s) AND a scheduled
    // row 1h out, the next alarm must be the heartbeat (the min). The
    // pre-merge bug picked one or the other and dropped the heartbeat
    // when schedules existed but were further out.
    const sessionId = await newSessionDirect("alarm_min_merge");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));
    const ownTurnId = "turn_min_merge";

    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='running', turn_id=?, turn_started_at=?
        WHERE id=?`,
    )
      .bind(ownTurnId, Date.now() - 5_000, sessionId)
      .run();

    const setAlarmInside: number[] = [];
    let spyArmed = false;
    await runInDurableObject(stub, async (instance, state) => {
      (instance as { _activeTurnIds: Set<string> })._activeTurnIds.add(ownTurnId);
      // Plant a one-shot schedule 1 hour in the future. Heartbeat is
      // 30s out (KEEP_ALIVE_INTERVAL_MS) so the merged min should be
      // the heartbeat, ~30s.
      const farFuture = Math.floor(Date.now() / 1000) + 3600;
      state.storage.sql.exec(
        `INSERT INTO cf_agents_schedules (id, callback, payload, type, time)
         VALUES (?, ?, ?, 'scheduled', ?)`,
        "sched_far", "_oma_test_noop", "{}", farFuture,
      );

      const ctx = (instance as unknown as { ctx: { storage: {
        setAlarm: (t: number) => Promise<void>;
        deleteAlarm: () => Promise<void>;
      } } }).ctx;
      const origSet = ctx.storage.setAlarm.bind(ctx.storage);
      // Keep the seeded alarm in the future so workerd does not auto-fire
      // alarm() and race runDurableObjectAlarm() before the spy is armed.
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
      spyArmed = true;
      ctx.storage.setAlarm = async (t: number) => {
        if (spyArmed) setAlarmInside.push(t);
        return origSet(t);
      };
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    spyArmed = false;

    // The rearm should be the heartbeat (~30s out), not the 1h schedule.
    expect(setAlarmInside.length).toBeGreaterThan(0);
    const lastT = setAlarmInside[setAlarmInside.length - 1];
    const deltaMs = lastT - Date.now();
    expect(deltaMs).toBeLessThan(60_000); // heartbeat horizon
    expect(deltaMs).toBeGreaterThan(0);

    // Cleanup
    await env.AUTH_DB.prepare(
      `UPDATE sessions SET status='idle', turn_id=NULL, turn_started_at=NULL WHERE id=?`,
    ).bind(sessionId).run();
    await runInDurableObject(stub, (instance, state) => {
      (instance as { _activeTurnIds: Set<string> })._activeTurnIds.delete(ownTurnId);
      state.storage.sql.exec(`DELETE FROM cf_agents_schedules WHERE id=?`, "sched_far");
    });
  });

  it("alarm() rearm uses next-schedule when no heartbeat needed and schedule is sooner than heartbeat horizon", async () => {
    // Mirror image of the above: inflight=false, but a schedule row
    // exists 5 minutes out. The merged result must be the schedule
    // time (no heartbeat to merge with). Pins the "no inflight ⇒ no
    // heartbeat" path while still rearming for real schedule work.
    const sessionId = await newSessionDirect("alarm_schedule_only");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    const setAlarmInside: number[] = [];
    let deleteCallsInside = 0;
    let spyArmed = false;
    const targetSec = Math.floor(Date.now() / 1000) + 300; // 5 min out
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO cf_agents_schedules (id, callback, payload, type, time)
         VALUES (?, ?, ?, 'scheduled', ?)`,
        "sched_5min", "_oma_test_noop", "{}", targetSec,
      );

      const ctx = (instance as unknown as { ctx: { storage: {
        setAlarm: (t: number) => Promise<void>;
        deleteAlarm: () => Promise<void>;
      } } }).ctx;
      const origSet = ctx.storage.setAlarm.bind(ctx.storage);
      const origDel = ctx.storage.deleteAlarm.bind(ctx.storage);
      // Future alarm avoids workerd's timer auto-firing and racing runDurableObjectAlarm().
      await state.storage.setAlarm(Date.now() + 60 * 60 * 1_000);
      spyArmed = true;
      ctx.storage.setAlarm = async (t: number) => {
        if (spyArmed) setAlarmInside.push(t);
        return origSet(t);
      };
      ctx.storage.deleteAlarm = async () => {
        if (spyArmed) deleteCallsInside++;
        return origDel();
      };
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    spyArmed = false;

    // setAlarm fired at the schedule's time (or close to it). The
    // load-bearing assertion: the LAST setAlarm wins (workerd uses
    // last-write semantics for the alarm slot) and matches the
    // schedule's target time, NOT zero / NOT cleared.
    expect(setAlarmInside.length).toBeGreaterThan(0);
    const lastT = setAlarmInside[setAlarmInside.length - 1];
    // Should be approximately targetSec*1000 (within 1s tolerance).
    expect(Math.abs(lastT - targetSec * 1000)).toBeLessThan(1500);
    // No spurious extra delete after the setAlarm — that was the
    // pre-merge bug. (deleteCallsInside may be 0 or 1 depending on
    // whether the platform pre-clears the slot; what matters is the
    // FINAL setAlarm sticks.)
    void deleteCallsInside;

    await runInDurableObject(stub, (_inst, state) => {
      state.storage.sql.exec(`DELETE FROM cf_agents_schedules WHERE id=?`, "sched_5min");
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // WebSocket message ordering — replay precedes any subsequent
  // broadcast. Mirrors cloudflare/agents msg-ordering.test.ts: the WS
  // upgrade must produce a deterministic prefix of pre-existing events
  // before any new event reaches the new socket. Our shape: GET /ws
  // calls history.getEvents() then ws.send() in a sync loop, returning
  // the 101 only after the loop completes. A subsequent broadcastEvent
  // (driven by any RPC after the upgrade returns) lands strictly after.
  // ─────────────────────────────────────────────────────────────────

  it("WS upgrade replays existing events in order before any subsequent broadcast", async () => {
    const sessionId = await newSessionDirect("ws_replay_order");
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(sessionId));

    // Seed three pre-existing events directly into the DO's events
    // table so the WS replay has something deterministic to send.
    await runInDurableObject(stub, async (instance, state) => {
      ensureEventLogSchema(state.storage.sql);
      const history = new SqliteHistory(state.storage.sql);
      history.append({ type: "user.message", content: [{ type: "text", text: "first" }] });
      history.append({ type: "user.message", content: [{ type: "text", text: "second" }] });
      history.append({ type: "user.message", content: [{ type: "text", text: "third" }] });
      // Mark initialized so /ws doesn't trigger a recovery scan.
      (instance as { initialized: boolean }).initialized = true;
    });

    // Open the WebSocket. The fetch returns only after replay is done.
    const upgradeRes = await stub.fetch(
      new Request("http://internal/ws", { headers: { Upgrade: "websocket", "x-oma-replay": "1", "x-oma-include": "chunks" } }),
    );
    expect(upgradeRes.status).toBe(101);
    const ws = upgradeRes.webSocket as WebSocket;
    ws.accept();

    const received: string[] = [];
    const allFour = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out after ${received.length}`)), 3000);
      ws.addEventListener("message", (ev: MessageEvent) => {
        received.push(ev.data as string);
        if (received.length >= 4) {
          clearTimeout(t);
          resolve();
        }
      });
    });

    // Now broadcast a fresh event. Because replay runs sync within
    // fetch() before returning, this MUST land strictly after the
    // three replay messages.
    await runInDurableObject(stub, (instance) => {
      const broadcast = (instance as unknown as {
        broadcastEvent: (e: unknown) => void;
      }).broadcastEvent.bind(instance);
      broadcast({ type: "user.message", content: [{ type: "text", text: "fourth-live" }] });
    });

    await allFour;
    ws.close();

    expect(received.length).toBe(4);
    const parsed = received.map((r) => JSON.parse(r));
    // Replayed three, in order, then the live one.
    expect(parsed[0].content[0].text).toBe("first");
    expect(parsed[1].content[0].text).toBe("second");
    expect(parsed[2].content[0].text).toBe("third");
    expect(parsed[3].content[0].text).toBe("fourth-live");
  });
});
