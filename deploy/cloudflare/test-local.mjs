#!/usr/bin/env node
/**
 * Real SQLite-backed zero-network E2E verification for OpenMA v2 Cloudflare Workers Shell
 * (ADR 0019 `SessionDO` Per-Session SQLite Sharding + CF Queue Offload + R2 Dormant Freeze + Lazy Hydration).
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) + `node:module` (`registerHooks`) to execute
 * the EXACT unmodified `deploy/cloudflare/src/worker.mjs` and `SessionDO` class locally.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const CF_DIR = import.meta.dirname;
const WASM_PATH = resolve(CF_DIR, "src/openma_wasm.wasm");
const MIGRATION_PATH = resolve(CF_DIR, "migrations/0001_v2_kernel.sql");

// Emulate Cloudflare Workers static precompiled `.wasm` ES module import
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".wasm")) {
      const parentDir = context.parentURL ? resolve(fileURLToPath(context.parentURL), "..") : CF_DIR;
      return {
        url: pathToFileURL(resolve(parentDir, specifier)).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".wasm")) {
      const abs = fileURLToPath(url);
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import { readFileSync } from "node:fs";
          export default new WebAssembly.Module(readFileSync(${JSON.stringify(abs)}));
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { default: worker, SessionDO } = await import("./src/worker.mjs");
const { decodeStoredEventPayload, parseSeekableZstdFooter } = await import("./src/blob-port.mjs");

// ---------------------------------------------------------------------------
// Real `node:sqlite` Harnesses for Global D1, Per-Session `SessionDO`, Queue & R2
// ---------------------------------------------------------------------------

function createSqliteD1Shim(sqliteDb) {
  function execOne(sql, params) {
    const stmt = sqliteDb.prepare(sql);
    const upper = sql.trimStart().toUpperCase();
    if (upper.startsWith("SELECT") || upper.startsWith("PRAGMA")) {
      const results = stmt.all(...params);
      return { success: true, results, meta: { changes: 0 } };
    }
    const info = stmt.run(...params);
    return { success: true, results: [], meta: { changes: Number(info.changes ?? 0) } };
  }

  function makePrepared(sql, params = []) {
    return {
      _sql: sql,
      _params: params,
      bind(...next) {
        return makePrepared(sql, next);
      },
      async run() {
        return execOne(sql, params);
      },
      async all() {
        return execOne(sql, params);
      },
      async first() {
        const res = execOne(sql, params);
        return res.results[0] ?? null;
      },
    };
  }

  return {
    _raw: sqliteDb,
    prepare(sql) {
      return makePrepared(sql, []);
    },
    async batch(stmts) {
      sqliteDb.exec("BEGIN IMMEDIATE");
      try {
        const out = stmts.map((s) => execOne(s._sql, s._params));
        sqliteDb.exec("COMMIT");
        return out;
      } catch (err) {
        sqliteDb.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

function createSessionDoStorageShim(sqliteDb) {
  let alarmAtMs = null;

  const sql = {
    exec(query, ...params) {
      const stmt = sqliteDb.prepare(query);
      const upper = query.trimStart().toUpperCase();
      let rows = [];
      let rowsWritten = 0;
      if (upper.startsWith("SELECT") || upper.startsWith("PRAGMA")) {
        rows = stmt.all(...params);
      } else {
        const info = stmt.run(...params);
        rowsWritten = Number(info.changes ?? 0);
      }
      return {
        rowsWritten,
        [Symbol.iterator]() {
          return rows[Symbol.iterator]();
        },
        one() {
          return rows[0] ?? null;
        },
        toArray() {
          return rows;
        },
      };
    },
  };

  return {
    _raw: sqliteDb,
    getAlarmAtMs: () => alarmAtMs,
    clearAlarm: () => {
      alarmAtMs = null;
    },
    sql,
    transactionSync(fn) {
      sqliteDb.exec("BEGIN IMMEDIATE");
      try {
        const out = fn();
        sqliteDb.exec("COMMIT");
        return out;
      } catch (err) {
        sqliteDb.exec("ROLLBACK");
        throw err;
      }
    },
    async setAlarm(ts) {
      alarmAtMs = Number(ts);
    },
  };
}

function createSessionDoNamespaceShim(getEnv) {
  const shards = new Map();
  return {
    shards,
    idFromName(name) {
      return { toString: () => String(name), name: String(name) };
    },
    get(id) {
      const key = id.name || id.toString();
      if (!shards.has(key)) {
        const sqliteDb = new DatabaseSync(":memory:");
        const storage = createSessionDoStorageShim(sqliteDb);
        let initPromise = Promise.resolve();
        const ctx = {
          storage,
          blockConcurrencyWhile(fn) {
            initPromise = Promise.resolve().then(fn);
            return initPromise;
          },
        };
        const instance = new SessionDO(ctx, getEnv());
        shards.set(key, { instance, storage, sqliteDb, ready: () => initPromise });
      }
      const entry = shards.get(key);
      return {
        async fetch(urlOrReq, init) {
          await entry.ready();
          const req = urlOrReq instanceof Request ? urlOrReq : new Request(urlOrReq, init);
          return entry.instance.fetch(req);
        },
        async triggerAlarm() {
          await entry.ready();
          entry.storage.clearAlarm();
          await entry.instance.alarm();
        },
      };
    },
  };
}

function createR2Mock() {
  const map = new Map();
  const stats = { rangeGets: 0, fullGets: 0, bytesRead: 0 };
  return {
    map,
    stats,
    async put(key, data, opts = {}) {
      const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
      map.set(key, { bytes, customMetadata: opts.customMetadata || {} });
    },
    async get(key, opts = {}) {
      const entry = map.get(key);
      if (!entry) return null;
      if (opts?.range && Number.isInteger(opts.range.offset) && Number.isInteger(opts.range.length)) {
        stats.rangeGets += 1;
        const slice = entry.bytes.slice(
          opts.range.offset,
          opts.range.offset + opts.range.length,
        );
        stats.bytesRead += slice.byteLength;
        return {
          async arrayBuffer() {
            return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
          },
        };
      }
      stats.fullGets += 1;
      stats.bytesRead += entry.bytes.byteLength;
      return {
        async arrayBuffer() {
          return entry.bytes.buffer.slice(
            entry.bytes.byteOffset,
            entry.bytes.byteOffset + entry.bytes.byteLength,
          );
        },
      };
    },
    async head(key) {
      const entry = map.get(key);
      if (!entry) return null;
      return { size: entry.bytes.byteLength, customMetadata: entry.customMetadata };
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

async function main() {
  const globalD1Raw = new DatabaseSync(":memory:");
  globalD1Raw.exec(readFileSync(MIGRATION_PATH, "utf8"));
  const globalD1 = createSqliteD1Shim(globalD1Raw);
  const r2 = createR2Mock();
  const queueMessages = [];

  const env = {
    DB: globalD1,
    BLOBS: r2,
    OPENMA_API_KEY: "oma_cf_test",
    OPENMA_CF_DORMANT_FREEZE_AFTER_MS: "0",
    COMPUTE_OFFLOAD: {
      async send(msg) {
        queueMessages.push(msg);
      },
    },
  };
  env.SESSION_DO = createSessionDoNamespaceShim(() => env);

  const auth = { "x-api-key": "oma_cf_test" };
  const execCtx = { waitUntil: () => {} };

  // 1. `/healthz` reports `session_do_sqlite_shard` + `cloudflare_r2` + all 4 WASM ILVM checks!
  const healthRes = await worker.fetch(new Request("https://cf.test/healthz"), env, execCtx);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.hot_store_mode, "session_do_sqlite_shard");
  assert.equal(health.blob_backend, "cloudflare_r2");
  assert.equal(health.wasm.ilvm_parity.anti_vacuity_rejected, "INV_TEL_NO_SLEEP_DEADLOCK");
  assert.equal(
    health.wasm.ilvm_parity.event_log_tiering_anti_vacuity_rejected,
    "INV_ELT_NEVER_DELETE_UNARCHIVED",
  );

  // 2. Adversarial `/internal/cas-test` passes ALL 6-CAS + Cold Hibernation + Archive/GC inside SessionDO SQLite!
  const casRes = await worker.fetch(
    new Request("https://cf.test/internal/cas-test", { method: "POST", headers: auth }),
    env,
    execCtx,
  );
  assert.equal(casRes.status, 200);
  const cas = await casRes.json();
  assert.equal(cas.ok, true, `CAS self-test failed inside SessionDO SQLite: ${JSON.stringify(cas)}`);
  assert.equal(cas.hot_store_mode, "session_do_sqlite_shard");
  assert.equal(cas.hot_rows_after_freeze_gc, 0);

  // 3. Create Agent + 2 Independent Sessions (`sess_a`, `sess_b`) -> physically isolated SQLite shards!
  const agtRes = await worker.fetch(
    new Request("https://cf.test/v1/agents", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ name: "CF Sharded Agent", provider: "local-demo", model: "local-demo-v2" }),
    }),
    env,
    execCtx,
  );
  assert.equal(agtRes.status, 201);
  const agt = await agtRes.json();

  for (const sid of ["sess_a", "sess_b"]) {
    const sRes = await worker.fetch(
      new Request("https://cf.test/v1/sessions", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ session_id: sid, agent_id: agt.agent_id }),
      }),
      env,
      execCtx,
    );
    assert.equal(sRes.status, 201);
    const sJson = await sRes.json();
    assert.equal(sJson.hot_store_mode, "session_do_sqlite_shard");

    const evRes = await worker.fetch(
      new Request(`https://cf.test/v1/sessions/${sid}/events`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          thread_id: "main",
          events: [{ type: "user.message", payload: { text: `hello from ${sid}` } }],
        }),
      }),
      env,
      execCtx,
    );
    assert.equal(evRes.status, 201);
    const evJson = await evRes.json();
    assert.equal(evJson.hot_store_mode, "session_do_sqlite_shard");
    assert.equal(evJson.dispatch_mode, "cf_do_shard_queue");
  }

  // Verify 2 physically isolated SessionDO SQLite shards exist AND global D1 `session_events` has 0 rows!
  assert.ok(env.SESSION_DO.shards.has("default:sess_a"));
  assert.ok(env.SESSION_DO.shards.has("default:sess_b"));
  const globalD1HotCount = globalD1Raw.prepare("SELECT COUNT(*) AS cnt FROM session_events").get();
  assert.equal(
    Number(globalD1HotCount.cnt),
    0,
    "Global D1 must hold 0 hot session_events rows in session_do_sqlite_shard mode!",
  );

  // 4. Drain `COMPUTE_OFFLOAD` Queue -> runs Ring 1 WASM on `sess_a` DO SQLite + writes usage_events to global D1!
  assert.equal(queueMessages.length, 2);
  let acked = 0;
  await worker.queue(
    {
      messages: queueMessages.splice(0).map((body) => ({
        body,
        ack: () => {
          acked += 1;
        },
        retry: () => {
          throw new Error("queue message should not retry");
        },
      })),
    },
    env,
  );
  assert.equal(acked, 2);

  const usageRows = globalD1Raw.prepare("SELECT COUNT(*) AS cnt FROM usage_events").get();
  assert.equal(Number(usageRows.cnt), 2, "Low-frequency usage_events metering stays in global D1");

  const shardA = env.SESSION_DO.shards.get("default:sess_a");
  assert.equal(
    Number(shardA.sqliteDb.prepare("SELECT COUNT(*) AS cnt FROM session_events").get().cnt),
    4,
    "sess_a DO SQLite must hold 4 events (user + running + agent.message + idle)",
  );

  // 5. Trigger `SessionDO.alarm()` on quiescent `sess_a`:
  //    (a) Before `idle_after_ms` elapses -> schedules ONE future alarm without freezing prematurely!
  env.OPENMA_CF_DORMANT_FREEZE_AFTER_MS = "60";
  const doAStub = env.SESSION_DO.get(env.SESSION_DO.idFromName("default:sess_a"));
  await doAStub.triggerAlarm();
  assert.equal(
    Number(shardA.sqliteDb.prepare("SELECT COUNT(*) AS cnt FROM session_events").get().cnt),
    4,
    "must not freeze before idle_after_ms elapses",
  );
  assert.ok(
    shardA.storage.getAlarmAtMs() > Date.now(),
    "must schedule one single future alarm at updated_at_ms + idle_after_ms",
  );

  //    (b) Once idle_after_ms elapses -> auto-freezes to R2 `env.BLOBS`, GCs DO SQLite to 0 hot rows,
  //        and disarms alarm completely ($0 idle DO billing)!
  await new Promise((r) => setTimeout(r, 75));
  await doAStub.triggerAlarm();

  assert.equal(
    Number(shardA.sqliteDb.prepare("SELECT COUNT(*) AS cnt FROM session_events").get().cnt),
    0,
    "Dormant freeze alarm must GC SessionDO SQLite down to 0 hot event rows!",
  );
  assert.equal(
    shardA.storage.getAlarmAtMs(),
    null,
    "Once fully frozen, SessionDO alarm MUST disarm completely ($0 idle DO cost)!",
  );
  assert.ok(r2.map.size >= 2, "R2 BLOBS must contain immutable cold segment + Zone-Map manifest");
  const zstKey = [...r2.map.keys()].find((k) => k.endsWith(".jsonl.zst"));
  assert.ok(zstKey, "Dormant freeze MUST archive cold segment as RFC 8878 Seekable Zstd (.jsonl.zst)");
  assert.equal(
    parseSeekableZstdFooter(r2.map.get(zstKey).bytes).length,
    1,
    "R2 Seekable Zstd archive must carry a valid RFC 8878 Seek Table footer",
  );

  // 6. Transparent cold read (`GET /v1/sessions/sess_a/events` + `?types=agent.message` + SSE)
  const rangeGetsBefore = r2.stats.rangeGets;
  const coldReadRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_a/events", { headers: auth }),
    env,
    execCtx,
  );
  assert.equal(coldReadRes.status, 200);
  const coldRead = await coldReadRes.json();
  assert.deepEqual(
    coldRead.data.map((e) => e.thread_seq),
    [1, 2, 3, 4],
  );
  assert.ok(
    r2.stats.rangeGets > rangeGetsBefore,
    "Cold read of Seekable Zstd segment MUST issue R2 Range GET!",
  );

  const filteredRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_a/events?types=agent.message", { headers: auth }),
    env,
    execCtx,
  );
  const filtered = await filteredRes.json();
  assert.equal(filtered.data.length, 1);
  assert.equal(filtered.data[0].event_type, "agent.message");

  // 7. Zero-blocking wake-on-write on 0-hot-row frozen `sess_a` -> Queue consumer lazy-hydrates from R2!
  const wakeRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_a/events", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        thread_id: "main",
        events: [{ type: "user.message", payload: { text: "wake after freeze" } }],
      }),
    }),
    env,
    execCtx,
  );
  assert.equal(wakeRes.status, 201);
  assert.equal(queueMessages.length, 1);

  await worker.queue(
    {
      messages: queueMessages.splice(0).map((body) => ({
        body,
        ack: () => {},
        retry: () => {
          throw new Error("wake offload should not retry");
        },
      })),
    },
    env,
  );

  // Full session read now seamlessly stitches R2 cold `[1..4]` + DO SQLite hot `[5..8]`!
  const stitchedRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_a/events", { headers: auth }),
    env,
    execCtx,
  );
  const stitched = await stitchedRes.json();
  assert.deepEqual(
    stitched.data.map((e) => e.thread_seq),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );

  // 8. Legacy `OPENMA_CF_HOT_STORE=d1` backwards-compatibility verification
  const legacyEnv = { ...env, OPENMA_CF_HOT_STORE: "d1" };
  const legHealth = await (
    await worker.fetch(new Request("https://cf.test/healthz"), legacyEnv, execCtx)
  ).json();
  assert.equal(legHealth.hot_store_mode, "d1_global");
  const legCas = await (
    await worker.fetch(
      new Request("https://cf.test/internal/cas-test", { method: "POST", headers: auth }),
      legacyEnv,
      execCtx,
    )
  ).json();
  assert.equal(legCas.ok, true);
  assert.equal(legCas.hot_store_mode, "d1_global");

  // 9. Verify full Kernel Management Plane CRUD on real D1 SQLite + R2 (via unified Hono kernel-app.mjs)
  const jsonAuth = { ...auth, "content-type": "application/json" };

  // Vault + AES-256-GCM zero-leak Credential + Delete
  const vRes = await worker.fetch(
    new Request("https://cf.test/v1/vaults", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ name: "CF Prod Vault" }),
    }),
    env,
    execCtx,
  );
  assert.equal(vRes.status, 201);
  const vRec = await vRes.json();
  const cRes = await worker.fetch(
    new Request(`https://cf.test/v1/vaults/${vRec.vault_id}/credentials`, {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ kind: "bearer", display_name: "CF Token", secret: { token: "cf_secret_val" } }),
    }),
    env,
    execCtx,
  );
  assert.equal(cRes.status, 201);
  const cRec = await cRes.json();
  assert.equal(cRec.secret, undefined);
  assert.equal(cRec.ciphertext, undefined);
  const cDelRes = await worker.fetch(
    new Request(`https://cf.test/v1/vaults/${vRec.vault_id}/credentials/${cRec.credential_id}`, {
      method: "DELETE",
      headers: auth,
    }),
    env,
    execCtx,
  );
  assert.equal(cDelRes.status, 200);
  assert.equal((await cDelRes.json()).deleted, true);

  // Memory Store + CAS v1 -> stale 409 -> v2 + Audit Redaction
  const msRes = await worker.fetch(
    new Request("https://cf.test/v1/memory-stores", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ name: "CF Memory", description: "D1 store" }),
    }),
    env,
    execCtx,
  );
  assert.equal(msRes.status, 201);
  const msRec = await msRes.json();
  const m1Res = await worker.fetch(
    new Request(`https://cf.test/v1/memory-stores/${msRec.store_id}/memories`, {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ path: "/edge/note.md", content: "v1 edge" }),
    }),
    env,
    execCtx,
  );
  assert.equal(m1Res.status, 201);
  const staleRes = await worker.fetch(
    new Request(`https://cf.test/v1/memory-stores/${msRec.store_id}/memories`, {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ path: "edge/note.md", content: "bad", expected_version: 99 }),
    }),
    env,
    execCtx,
  );
  assert.equal(staleRes.status, 409);
  const m2Res = await worker.fetch(
    new Request(`https://cf.test/v1/memory-stores/${msRec.store_id}/memories`, {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ path: "edge/note.md", content: "v2 edge", expected_version: 1 }),
    }),
    env,
    execCtx,
  );
  assert.equal(m2Res.status, 200);
  const m2 = await m2Res.json();
  assert.equal(m2.memory.version, 2);
  const redRes = await worker.fetch(
    new Request(`https://cf.test/v1/memory-stores/${msRec.store_id}/versions/${m2.version.version_id}/redact`, {
      method: "POST",
      headers: auth,
    }),
    env,
    execCtx,
  );
  assert.equal(redRes.status, 200);
  const red = await redRes.json();
  assert.equal(red.inline_content, null);
  assert.equal(red.content_sha256, null);
  assert.ok(red.redacted_at_ms > 0);

  // Skills v1 -> v2 + Versions (R2-backed)
  const sk1Res = await worker.fetch(
    new Request("https://cf.test/v1/skills", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ skill_id: "sk_cf", name: "Edge Skill", content: "# v1" }),
    }),
    env,
    execCtx,
  );
  assert.equal(sk1Res.status, 201);
  const sk2Res = await worker.fetch(
    new Request("https://cf.test/v1/skills", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ skill_id: "sk_cf", name: "Edge Skill v2", content: "# v2" }),
    }),
    env,
    execCtx,
  );
  assert.equal(sk2Res.status, 200);
  assert.equal((await sk2Res.json()).skill.latest_version, 2);
  const skVers = await (
    await worker.fetch(new Request("https://cf.test/v1/skills/sk_cf/versions", { headers: auth }), env, execCtx)
  ).json();
  assert.equal(skVers.data.length, 2);

  // Files + R2 round-trip `?include_content=true`
  const fRes = await worker.fetch(
    new Request("https://cf.test/v1/files", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ filename: "edge.txt", mime_type: "text/plain", content: "Hello R2!" }),
    }),
    env,
    execCtx,
  );
  assert.equal(fRes.status, 201);
  const fRec = await fRes.json();
  const fPreview = await (
    await worker.fetch(
      new Request(`https://cf.test/v1/files/${fRec.file_id}?include_content=true`, { headers: auth }),
      env,
      execCtx,
    )
  ).json();
  assert.equal(fPreview.content, "Hello R2!");

  // Usage totals + CMA event_deltas[] invalid value 400 validation
  const uRes = await worker.fetch(new Request("https://cf.test/v1/usage", { headers: auth }), env, execCtx);
  assert.equal(uRes.status, 200);
  const uJson = await uRes.json();
  assert.equal(typeof uJson.totals?.cost_picodollars, "number");

  const badDeltaRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_a/events/stream?event_deltas[]=invalid.type", { headers: auth }),
    env,
    execCtx,
  );
  assert.equal(badDeltaRes.status, 400);

  // 10. Verify AMA Multi-Thread CRUD (`GET /threads`, `POST /threads/:tid/archive`, 400 primary, 409 archived append, per-thread SSE)
  // Seed a child thread `sub_audit` on `sess_b`
  const subAppendRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/events", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({
        thread_id: "sub_audit",
        events: [{ type: "user.message", payload: { text: "Audit sub-task" } }],
      }),
    }),
    env,
    execCtx,
  );
  assert.equal(subAppendRes.status, 201);
  // Drain queue so `sub_audit` settles to idle before archiving
  await worker.queue(
    {
      messages: queueMessages.splice(0).map((body) => ({
        body,
        ack: () => {},
        retry: () => {
          throw new Error("sub_audit queue should not retry");
        },
      })),
    },
    env,
  );

  // List threads includes both `main` and `sub_audit`
  const threads1Res = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/threads", { headers: auth }),
    env,
    execCtx,
  );
  assert.equal(threads1Res.status, 200);
  const threads1 = await threads1Res.json();
  assert.deepEqual(
    threads1.data.map((t) => t.thread_id),
    ["main", "sub_audit"],
  );

  // Per-thread SSE stream alias (`/threads/:tid/stream`) returns ONLY `sub_audit` events
  const threadSseRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/threads/sub_audit/stream", { headers: auth }),
    env,
    execCtx,
  );
  assert.equal(threadSseRes.status, 200);
  assert.ok(threadSseRes.headers.get("content-type")?.includes("text/event-stream"));
  const threadSseBody = await threadSseRes.text();
  assert.ok(threadSseBody.includes("Audit sub-task"), "per-thread SSE must include sub_audit events");
  assert.equal(
    threadSseBody.includes("hello from sess_b"),
    false,
    "per-thread SSE must NOT leak main thread events",
  );

  // Archiving primary thread MUST fail 400 (INV-S15)
  const badPrimArchRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/threads/main/archive", {
      method: "POST",
      headers: auth,
    }),
    env,
    execCtx,
  );
  assert.equal(badPrimArchRes.status, 400);

  // Archiving idle child thread succeeds (200) and is idempotent on repeat
  const arch1Res = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/threads/sub_audit/archive", {
      method: "POST",
      headers: auth,
    }),
    env,
    execCtx,
  );
  assert.equal(arch1Res.status, 200);
  assert.equal((await arch1Res.json()).phase, "archived");
  const arch2Res = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/threads/sub_audit/archive", {
      method: "POST",
      headers: auth,
    }),
    env,
    execCtx,
  );
  assert.equal(arch2Res.status, 200);
  assert.equal((await arch2Res.json()).phase, "archived");

  // Default GET /threads excludes archived; ?include_archived=true returns both
  const threadsActive = await (
    await worker.fetch(new Request("https://cf.test/v1/sessions/sess_b/threads", { headers: auth }), env, execCtx)
  ).json();
  assert.deepEqual(
    threadsActive.data.map((t) => t.thread_id),
    ["main"],
  );
  const threadsAll = await (
    await worker.fetch(
      new Request("https://cf.test/v1/sessions/sess_b/threads?include_archived=true", { headers: auth }),
      env,
      execCtx,
    )
  ).json();
  assert.deepEqual(
    threadsAll.data.map((t) => t.thread_id),
    ["main", "sub_audit"],
  );

  // Appending to an archived thread MUST return 409 thread_archived
  const archivedAppendRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/events", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({
        thread_id: "sub_audit",
        events: [{ type: "user.message", payload: { text: "late write" } }],
      }),
    }),
    env,
    execCtx,
  );
  assert.equal(archivedAppendRes.status, 409);
  const archivedErr = await archivedAppendRes.json();
  assert.equal(archivedErr.error?.code, "thread_archived");

  // 11. Verify AMA Outcomes summary endpoint (`GET /v1/sessions/:id/outcomes`)
  const defOutRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/events", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({
        thread_id: "main",
        events: [
          {
            type: "user.define_outcome",
            payload: {
              outcome_id: "out_cf_smoke",
              description: "Edge outcome check",
              max_iterations: 2,
            },
          },
        ],
      }),
    }),
    env,
    execCtx,
  );
  assert.equal(defOutRes.status, 201);
  const outSummaryRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/outcomes", { headers: auth }),
    env,
    execCtx,
  );
  assert.equal(outSummaryRes.status, 200);
  const outSummary = await outSummaryRes.json();
  assert.equal(outSummary.active_outcome?.outcome_id, "out_cf_smoke");
  assert.equal(outSummary.active_outcome?.max_iterations, 2);

  // 12. Verify Northbound OSS-First Zstd Claim-Check + Post-Compaction Auto-Offload on SessionDO SQLite + R2
  const bigOutput = "Cloudflare R2 Northbound OSS-First tool result payload ".repeat(300);
  assert.ok(bigOutput.length > 15_000);
  const bigRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/events", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({
        thread_id: "main",
        events: [
          {
            type: "user.custom_tool_result",
            payload: { call_id: "cf_big_call", tool_name: "read_file", output: bigOutput },
          },
        ],
      }),
    }),
    env,
    execCtx,
  );
  assert.equal(bigRes.status, 201);
  const bigJson = await bigRes.json();
  const bigSeq = bigJson.events[0].thread_seq;

  // Inspect raw Southbound SessionDO SQLite row: MUST be compact (< 1.5 KiB), inline Zstd-compressed
  // (`zst1:<base64>`), and carry `blob_ref` + `call_id`!
  const shardB = env.SESSION_DO.shards.get("default:sess_b");
  const rawDoRow = shardB.sqliteDb
    .prepare("SELECT payload_json FROM session_events WHERE thread_id = 'main' AND thread_seq = ?")
    .get(bigSeq);
  assert.ok(rawDoRow.payload_json.length < 1500, "Southbound SessionDO SQLite row must stay strictly compact");
  assert.ok(
    rawDoRow.payload_json.startsWith("zst1:"),
    "Southbound SessionDO SQLite row >= 256B must be inline Zstd-compressed (zst1:)",
  );
  const parsedDoPayload = decodeStoredEventPayload(rawDoRow.payload_json);
  assert.equal(parsedDoPayload.externalized, true);
  assert.equal(parsedDoPayload.call_id, "cf_big_call");
  assert.ok(parsedDoPayload.blob_ref.key.endsWith(".json.zst"));
  assert.ok(r2.map.has(parsedDoPayload.blob_ref.key), "Claim-Check .json.zst payload must live in R2");

  // Northbound default GET restores exact lossless 16 KiB payload; `?hydrate_blobs=false` returns compact preview!
  const hydratedB = await (
    await worker.fetch(
      new Request(`https://cf.test/v1/sessions/sess_b/events?thread_id=main&after_seq=${bigSeq - 1}`, {
        headers: auth,
      }),
      env,
      execCtx,
    )
  ).json();
  assert.equal(hydratedB.data[0].payload.output, bigOutput);
  const compactB = await (
    await worker.fetch(
      new Request(
        `https://cf.test/v1/sessions/sess_b/events?thread_id=main&after_seq=${bigSeq - 1}&hydrate_blobs=false`,
        { headers: auth },
      ),
      env,
      execCtx,
    )
  ).json();
  assert.equal(compactB.data[0].payload.externalized, true);
  assert.ok(typeof compactB.data[0].payload.blob_ref.preview === "string");

  // Settle sess_b via Queue, then `POST /compact` -> auto-offloads `<= base_seq` to R2 Seekable Zstd
  // leaving ONLY the compact `session.compaction` row (1 hot row!) inside Southbound SessionDO SQLite!
  if (queueMessages.length > 0) {
    await worker.queue(
      {
        messages: queueMessages.splice(0).map((body) => ({
          body,
          ack: () => {},
          retry: () => {
            throw new Error("queue retry unexpected");
          },
        })),
      },
      env,
    );
  }
  const cmpRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/compact", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ thread_id: "main" }),
    }),
    env,
    execCtx,
  );
  assert.equal(cmpRes.status, 200);
  const cmpTiming = cmpRes.headers.get("server-timing") || "";
  assert.ok(cmpTiming.includes("db;dur=") && cmpTiming.includes("oss;dur=") && cmpTiming.includes("total;dur="), "POST /compact must emit Server-Timing");
  const exposeHdr = cmpRes.headers.get("access-control-expose-headers") || "";
  assert.ok(exposeHdr.includes("server-timing") && exposeHdr.includes("idempotency-replayed"));
  const cmpJson = await cmpRes.json();
  assert.equal(cmpJson.compacted, true);
  assert.equal(cmpJson.offload?.offloaded, true);
  assert.equal(cmpJson.offload?.encoding, "seekable_zstd");
  assert.equal(cmpJson.head.archived_seq, cmpJson.head.base_seq);
  const remainingHotB = Number(
    shardB.sqliteDb
      .prepare("SELECT COUNT(*) AS cnt FROM session_events WHERE thread_id = 'main'")
      .get().cnt,
  );
  assert.equal(
    remainingHotB,
    1,
    "After compaction + auto-offload, Southbound SessionDO SQLite MUST keep ONLY the 1 compact session.compaction row!",
  );

  // Full Northbound GET across R2 Seekable Zstd + Claim-Check still restores exact lossless bigOutput!
  const fullAfterCmpRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_b/events?thread_id=main", { headers: auth }),
    env,
    execCtx,
  );
  assert.equal(fullAfterCmpRes.status, 200);
  const fullTiming = fullAfterCmpRes.headers.get("server-timing") || "";
  assert.ok(
    fullTiming.includes("db;dur=") &&
      fullTiming.includes("oss;dur=") &&
      fullTiming.includes("hydrate;dur=") &&
      fullTiming.includes("total;dur="),
    "GET /events must emit Server-Timing breakdown",
  );
  const fullAfterCmp = await fullAfterCmpRes.json();
  const restoredBig = fullAfterCmp.data.find((e) => e.thread_seq === bigSeq);
  assert.equal(restoredBig?.payload?.output, bigOutput);

  // 12. Full CMA v1 Parity on Cloudflare (Models, Environments + BuildKit/Snapshot Plan Layers,
  //     Agent Update/Versions/Archive, Session Resources + ATIF Trajectory, Skills/Files/MemoryStores CRUD)
  const modelsRes = await worker.fetch(new Request("https://cf.test/v1/models?limit=2", { headers: auth }), env, execCtx);
  assert.equal(modelsRes.status, 200);
  const modelsJson = await modelsRes.json();
  assert.equal(modelsJson.data.length, 2);
  const modelGet = await worker.fetch(
    new Request(`https://cf.test/v1/models/${modelsJson.data[0].id}`, { headers: auth }),
    env,
    execCtx,
  );
  assert.equal(modelGet.status, 200);
  assert.equal((await modelGet.json()).type, "model");

  const envCreate = await worker.fetch(
    new Request("https://cf.test/v1/environments", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({
        name: "CF Dev Env",
        prep_strategy: "build_kit_first",
        config: { type: "cloud", packages: { apt: ["git"] } },
        _oma: { sandbox_image: "ubuntu:24.04" },
      }),
    }),
    env,
    execCtx,
  );
  assert.equal(envCreate.status, 201);
  const envObj = await envCreate.json();
  const planBk = await (
    await worker.fetch(
      new Request(`https://cf.test/v1/environments/${envObj.id}/plan-layers`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({
          buildkit_available: true,
          github_repos: [{ url: "https://tok:secret@github.com/openma-ai/open-managed-agents.git", resolved_commit_sha: "29ce6992", mount_path: "repo" }],
        }),
      }),
      env,
      execCtx,
    )
  ).json();
  assert.equal(planBk.effective_backend, "build_kit");
  assert.equal(planBk.layers.length, 3);
  assert.ok(!JSON.stringify(planBk).includes("tok:secret"));
  const planSnap = await (
    await worker.fetch(
      new Request(`https://cf.test/v1/environments/${envObj.id}/plan-layers`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({
          buildkit_available: false,
          github_repos: [{ url: "https://github.com/openma-ai/open-managed-agents", resolved_commit_sha: "29ce6992", mount_path: "repo" }],
        }),
      }),
      env,
      execCtx,
    )
  ).json();
  assert.equal(planSnap.effective_backend, "snapshot");
  assert.equal(planSnap.top_layer_key, planBk.top_layer_key);

  // First-class `environment_build` entity on Cloudflare: Base -> Stacked GitHub Overlay -> Single-Flight Hit -> Invalidate
  const cfBaseRes = await worker.fetch(
    new Request(`https://cf.test/v1/environments/${envObj.id}/builds`, {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({
        buildkit_available: true,
        artifact_ref: "oci://cf/base@sha256:111",
        secrets_scrubbed: true,
      }),
    }),
    env,
    execCtx,
  );
  assert.equal(cfBaseRes.status, 201);
  const cfBase = await cfBaseRes.json();
  assert.equal(cfBase.type, "environment_build");
  assert.equal(cfBase.status, "ready");

  const cfGhRes = await worker.fetch(
    new Request("https://cf.test/v1/environment_builds", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({
        environment_id: envObj.id,
        buildkit_available: true,
        github_repos: [
          {
            url: "https://tok:secret@github.com/openma-ai/open-managed-agents.git",
            resolved_commit_sha: "29ce6992",
            mount_path: "repo",
          },
        ],
      }),
    }),
    env,
    execCtx,
  );
  assert.equal(cfGhRes.status, 201);
  const cfGh = await cfGhRes.json();
  assert.equal(cfGh.parent_build_id, cfBase.id);
  assert.ok(!JSON.stringify(cfGh).includes("tok:secret"));

  const cfBadComplete = await worker.fetch(
    new Request(`https://cf.test/v1/environment_builds/${cfGh.id}/complete`, {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ artifact_ref: "oci://cf/gh@sha256:222", secrets_scrubbed: false }),
    }),
    env,
    execCtx,
  );
  assert.equal(cfBadComplete.status, 400);

  const cfOkComplete = await worker.fetch(
    new Request(`https://cf.test/v1/environment_builds/${cfGh.id}/complete`, {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ artifact_ref: "oci://cf/gh@sha256:222", secrets_scrubbed: true }),
    }),
    env,
    execCtx,
  );
  assert.equal(cfOkComplete.status, 200);
  assert.equal((await cfOkComplete.json()).status, "ready");

  const cfSfHitRes = await worker.fetch(
    new Request(`https://cf.test/v1/environments/${envObj.id}/builds`, {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({
        buildkit_available: true,
        github_repos: [
          {
            url: "https://github.com/openma-ai/open-managed-agents",
            resolved_commit_sha: "29ce6992",
            mount_path: "repo",
          },
        ],
      }),
    }),
    env,
    execCtx,
  );
  assert.equal(cfSfHitRes.status, 200);
  const cfSfHit = await cfSfHitRes.json();
  assert.equal(cfSfHit.id, cfGh.id);
  assert.equal(cfSfHit.single_flight_deduped, true);
  assert.equal(cfSfHit.cache_hits, 1);

  const cfInv = await worker.fetch(
    new Request(`https://cf.test/v1/environment_builds/${cfGh.id}/invalidate`, {
      method: "POST",
      headers: auth,
    }),
    env,
    execCtx,
  );
  assert.equal(cfInv.status, 200);
  assert.equal((await cfInv.json()).status, "gone");

  const envArch = await (
    await worker.fetch(new Request(`https://cf.test/v1/environments/${envObj.id}/archive`, { method: "POST", headers: auth }), env, execCtx)
  ).json();
  assert.equal(envArch.status, "archived");
  const envDel = await (
    await worker.fetch(new Request(`https://cf.test/v1/environments/${envObj.id}`, { method: "DELETE", headers: auth }), env, execCtx)
  ).json();
  assert.equal(envDel.deleted, true);

  // Agent version update + versions list
  const agtUpd = await (
    await worker.fetch(
      new Request(`https://cf.test/v1/agents/${agt.agent_id}`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ name: "CF Sharded Agent v2", model: "claude-opus-4-6" }),
      }),
      env,
      execCtx,
    )
  ).json();
  assert.equal(agtUpd.version, 2);
  const agtVers = await (
    await worker.fetch(new Request(`https://cf.test/v1/agents/${agt.agent_id}/versions`, { headers: auth }), env, execCtx)
  ).json();
  assert.equal(agtVers.data.length, 2);

  // Session resources + ATIF-v1.6 trajectory projection over Ring 1 WASM
  const resAdd = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_a/resources", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({
        type: "github_repository",
        url: "https://u:p@github.com/openma-ai/open-managed-agents.git",
        mount_path: "repo",
      }),
    }),
    env,
    execCtx,
  );
  assert.equal(resAdd.status, 201);
  const resItem = await resAdd.json();
  assert.equal(resItem.url, "https://github.com/openma-ai/open-managed-agents");

  const atifRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_a/trajectory?format=atif", { headers: auth }),
    env,
    execCtx,
  );
  assert.equal(atifRes.status, 200);
  const atifJson = await atifRes.json();
  assert.equal(atifJson.schema_version, "ATIF-v1.6");
  assert.ok(atifJson.steps.length >= 2);

  const resDel = await worker.fetch(
    new Request(`https://cf.test/v1/sessions/sess_a/resources/${resItem.id}`, { method: "DELETE", headers: auth }),
    env,
    execCtx,
  );
  assert.equal(resDel.status, 200);

  // 13. Wave 1 Governance (Pricing + Quota 402 budget_reached) & CMA workflow_runs auto-wake on Cloudflare!
  const cfWfRes = await worker.fetch(
    new Request("https://cf.test/v1/sessions/sess_a/workflow_runs", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ workflow_id: "wf_cf_edge", start_immediately: true }),
    }),
    env,
    execCtx,
  );
  assert.equal(cfWfRes.status, 201);
  const cfWf = await cfWfRes.json();
  const cfWfComp = await (
    await worker.fetch(
      new Request(`https://cf.test/v1/workflow_runs/${cfWf.id}/complete`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ output: { edge: "ok" } }),
      }),
      env,
      execCtx,
    )
  ).json();
  assert.equal(cfWfComp.status, "completed");
  assert.equal(cfWfComp.result_unread, false);
  assert.equal(cfWfComp.wakes_emitted, 1);
  assert.ok(cfWfComp.wake_event_id);

  // Verify `user.workflow_run_result` landed inside sess_a's SessionDO SQLite shard!
  const sessAEvs = await (
    await worker.fetch(new Request("https://cf.test/v1/sessions/sess_a/events", { headers: auth }), env, execCtx)
  ).json();
  assert.ok(sessAEvs.data.some((e) => e.event_type === "user.workflow_run_result"));

  // Workspace quota `max_active_sessions: 1` blocks creating another session with 429!
  await worker.fetch(
    new Request("https://cf.test/v1/governance/quota", {
      method: "PUT",
      headers: jsonAuth,
      body: JSON.stringify({ max_active_sessions: 1 }),
    }),
    env,
    execCtx,
  );
  const blockedSess = await worker.fetch(
    new Request("https://cf.test/v1/sessions", {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ agent_id: agt.agent_id }),
    }),
    env,
    execCtx,
  );
  assert.equal(blockedSess.status, 429);

  // Production multi-shell auth parity: HS256 JWT Bearer + HttpOnly Cookie + TrustedProxy HMAC + `/v1/auth/session`
  const { createHmac } = await import("node:crypto");
  const signHs256 = (secret, claims) => {
    const b64u = (v) =>
      Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
    const head = b64u({ alg: "HS256", typ: "JWT" });
    const body = b64u(claims);
    const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
    return `${head}.${body}.${sig}`;
  };
  const cfJwtSecret = "cf-jwt-test-secret";
  const cfProxySecret = "cf-bff-proxy-secret";
  const cfAuthEnv = {
    ...env,
    OPENMA_AUTH_JWT_SECRET: cfJwtSecret,
    OPENMA_AUTH_JWT_ISSUER: "https://sso.openma.ai",
    OPENMA_AUTH_JWT_AUDIENCE: "openma-console",
    OPENMA_AUTH_PROXY_SECRET: cfProxySecret,
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const cfJwt = signHs256(cfJwtSecret, {
    sub: "oidc_cf_user",
    iss: "https://sso.openma.ai",
    aud: "openma-console",
    org_id: "ws_oidc_cf",
    exp: nowSec + 300,
  });
  const cfJwtRes = await worker.fetch(
    new Request("https://cf.test/v1/auth/session", {
      headers: { authorization: `Bearer ${cfJwt}` },
    }),
    cfAuthEnv,
    execCtx,
  );
  assert.equal(cfJwtRes.status, 200);
  const cfJwtBody = await cfJwtRes.json();
  assert.equal(cfJwtBody.subject_id, "oidc_cf_user");
  assert.equal(cfJwtBody.workspace_id, "ws_oidc_cf");

  const cfCookieRes = await worker.fetch(
    new Request("https://cf.test/v1/auth/session", {
      headers: { cookie: `better-auth.session_token=${cfJwt}` },
    }),
    cfAuthEnv,
    execCtx,
  );
  assert.equal(cfCookieRes.status, 200);

  const cfBadJwtRes = await worker.fetch(
    new Request("https://cf.test/v1/auth/session", {
      headers: { authorization: `Bearer ${signHs256("wrong", { sub: "x", exp: nowSec + 300 })}` },
    }),
    cfAuthEnv,
    execCtx,
  );
  assert.equal(cfBadJwtRes.status, 401);

  const cfProxyExp = nowSec + 120;
  const cfProxySig = createHmac("sha256", cfProxySecret)
    .update(`cf_bff_user|ws_cf_bff|${cfProxyExp}|*`)
    .digest("hex");
  const cfProxyRes = await worker.fetch(
    new Request("https://cf.test/v1/auth/session", {
      headers: {
        "x-openma-proxy-subject": "cf_bff_user",
        "x-openma-proxy-workspace": "ws_cf_bff",
        "x-openma-proxy-exp": String(cfProxyExp),
        "x-openma-proxy-scopes": "*",
        "x-openma-proxy-signature": cfProxySig,
      },
    }),
    cfAuthEnv,
    execCtx,
  );
  assert.equal(cfProxyRes.status, 200);
  const cfProxyBody = await cfProxyRes.json();
  assert.equal(cfProxyBody.subject_id, "cf_bff_user");
  assert.equal(cfProxyBody.workspace_id, "ws_cf_bff");

  // 15. Verify Cloud ILVM `episode_step_v1` Multi-Turn Inline Tool Execution (live env-bond-ts + SSRF web_fetch!)
  const { buildProjectedBelief, drainIlvmControllerSteps, executeIlvmEpisodeStep } = await import(
    "./src/controller-loop.mjs"
  );
  const { createHttpPort } = await import("./src/http-port.mjs");
  const { dispatchWasm } = await import("./src/wasm-bridge.mjs");
  const { InMemorySandboxAdapter, startNodeEnvBondServer } = await import(
    "../../bonds/env-bond-ts/src/index.mjs"
  );
  const {
    casAcquireLease,
    casAppendUserEvents,
    casCommitRunnerEvents,
    casParkThreadForCalls,
    casSettleThread,
    ensureThread,
    readThreadHead,
    readThreadLease,
  } = await import("./src/d1-cas.mjs");

  const sidecar = await startNodeEnvBondServer({
    adapter: new InMemorySandboxAdapter("cf-inline-sim"),
  });
  try {
    const toolDb = env.DB;
    const toolKey = { workspaceId: "default", sessionId: "sess_cf_inline_tools", threadId: "main" };
    await ensureThread(toolDb, toolKey.workspaceId, toolKey.sessionId, toolKey.threadId, Date.now());
    await casAppendUserEvents(
      toolDb,
      toolKey,
      0,
      [
        {
          event_id: "ev_cf_inline_u1",
          event_type: "user.message",
          is_user_input: true,
          payload: { text: "Run bash and check metadata SSRF" },
          created_at_ms: Date.now(),
        },
      ],
      Date.now(),
    );

    let llmCalls = 0;
    const stubFetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith(sidecar.url)) {
        return fetch(urlStr, init);
      }
      llmCalls += 1;
      if (llmCalls === 1) {
        return new Response(
          JSON.stringify({
            id: "msg_cf_t1",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "tool_use",
            usage: { input_tokens: 20, output_tokens: 15 },
            content: [
              {
                type: "tool_use",
                id: "call_cf_bash_1",
                name: "bash",
                input: { command: "echo hello-from-cloud-sandbox" },
              },
              {
                type: "tool_use",
                id: "call_cf_ssrf_1",
                name: "web_fetch",
                input: { url: "http://169.254.169.254/latest/meta-data/" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const reqBody = String(init?.body || "");
      assert.ok(
        reqBody.includes("ssrf_blocked"),
        "turn 2 LLM request must observe SSRF block result from turn 1",
      );
      return new Response(
        JSON.stringify({
          id: "msg_cf_t2",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          usage: { input_tokens: 35, output_tokens: 12 },
          content: [{ type: "text", text: "Cloud inline tool loop completed!" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const inlineBackend = {
      ensureThread: (ts) => ensureThread(toolDb, toolKey.workspaceId, toolKey.sessionId, toolKey.threadId, ts),
      readThreadHeadAndLease: async () => ({
        head: await readThreadHead(toolDb, toolKey.workspaceId, toolKey.sessionId, toolKey.threadId),
        lease: await readThreadLease(toolDb, toolKey.workspaceId, toolKey.sessionId, toolKey.threadId),
      }),
      acquireLease: (exp, owner, ts, ttl) => casAcquireLease(toolDb, toolKey, exp, owner, ts, ttl),
      readSessionMeta: async () => ({
        config_json: JSON.stringify({ shield_level: "Standard" }),
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        spec_json: JSON.stringify({ stream: false }),
      }),
      listHotEvents: async (afterSeq) => {
        const { results } = await toolDb
          .prepare(
            "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC",
          )
          .bind(toolKey.workspaceId, toolKey.sessionId, toolKey.threadId, afterSeq)
          .all();
        return (results ?? []).map((r) => ({
          ...r,
          thread_seq: Number(r.thread_seq),
          payload: decodeStoredEventPayload(r.payload_json),
        }));
      },
      insertUsageEvent: async () => {},
      commitRunnerEvents: (owner, epoch, evs, opts) =>
        casCommitRunnerEvents(toolDb, toolKey, owner, epoch, evs, opts),
      parkThreadForCalls: (owner, epoch, app, cons, open, ts) =>
        casParkThreadForCalls(toolDb, toolKey, owner, epoch, app, cons, open, ts),
      settleThread: (owner, epoch, app, cons, ts) =>
        casSettleThread(toolDb, toolKey, owner, epoch, app, cons, ts),
    };

    const httpPort = createHttpPort({ maxAttempts: 1, defaultTimeoutMs: 5000, maxInFlight: 4 });
    const drain = await drainIlvmControllerSteps(
      () =>
        executeIlvmEpisodeStep({
          key: toolKey,
          backend: inlineBackend,
          dispatchWasm,
          httpPort,
          fetchImpl: stubFetch,
          env: {
            ANTHROPIC_API_KEY: "sk-ant-test-inline",
            OPENMA_ENV_BOND_URL: sidecar.url,
          },
          runtimeLabel: "cf-inline-tool-test",
        }),
      4,
    );
    assert.equal(drain.steps_executed, 2, "must execute inline tools in step 1 and settle LLM answer in step 2");
    assert.equal(drain.phase, "idle");
    assert.equal(drain.ready_kind, "none");
    assert.equal(llmCalls, 2);
  } finally {
    await sidecar.close();
  }

  // 16. Verify Cloud L0 Micro-Compaction, Lossless Mabox Spill-to-File, SOTA Tools & Opt-In `ask_user`
  {
    const bigStdout = Array.from({ length: 260 }, (_, i) => `row-${String(i + 1).padStart(3, "0")}: payload-line`).join(
      "\n",
    );
    const sampleEvents = [
      { thread_seq: 1, event_id: "e1", event_type: "user.message", payload: { text: "inspect" } },
      {
        thread_seq: 2,
        event_id: "e2",
        event_type: "agent.tool_result",
        payload: {
          call_id: "old_big",
          name: "bash",
          observation: {
            Deterministic: {
              action_id: "old_big",
              payload: { exit_code: 0, stdout: bigStdout, output_file: "/tmp/oma-tool-outputs/old_big.txt" },
              cost_picodollars: 0,
            },
          },
        },
      },
      ...Array.from({ length: 8 }, (_, i) => ({
        thread_seq: 3 + i,
        event_id: `e${3 + i}`,
        event_type: "agent.tool_result",
        payload: {
          call_id: `recent_${i}`,
          name: "bash",
          observation: {
            Deterministic: {
              action_id: `recent_${i}`,
              payload: { exit_code: 0, stdout: i === 7 ? bigStdout : "ok" },
              cost_picodollars: 0,
            },
          },
        },
      })),
    ];
    const defaultBelief = buildProjectedBelief("main", sampleEvents, "inspect", {
      max_steps: 10,
      spent_steps: 1,
      max_cost_picodollars: 1_000_000,
      spent_cost_picodollars: 0,
    });
    assert.equal(defaultBelief.projected_context.enable_ask_user, undefined, "ask_user must NOT be default");
    const oldObs = defaultBelief.projected_context.events[1].payload.observation.Deterministic.payload;
    assert.equal(oldObs._micro_compacted, true, "older >4KB tool_result must be L0 micro-compacted");
    assert.equal(oldObs.output_file, "/tmp/oma-tool-outputs/old_big.txt");
    const recentObs = defaultBelief.projected_context.events[9].payload.observation.Deterministic.payload;
    assert.equal(recentObs._micro_compacted, undefined, "newest 8 events must stay verbatim");
    assert.equal(recentObs.stdout, bigStdout);

    const optInBelief = buildProjectedBelief(
      "main",
      sampleEvents,
      "inspect",
      defaultBelief.remaining_budget,
      { enable_ask_user: true },
    );
    assert.equal(optInBelief.projected_context.enable_ask_user, true);

    // Full Mabox spill + read_file slice + apply_patch + opt-in ask_user park cycle
    const mbxDb = env.DB;
    const mbxKey = { workspaceId: "default", sessionId: "sess_cf_mabox_sota", threadId: "main" };
    await ensureThread(mbxDb, mbxKey.workspaceId, mbxKey.sessionId, mbxKey.threadId, Date.now());
    await casAppendUserEvents(
      mbxDb,
      mbxKey,
      0,
      [
        {
          event_id: "ev_mbx_u1",
          event_type: "user.message",
          is_user_input: true,
          payload: { text: "Run big cmd, slice output, patch app.py, then ask user" },
          created_at_ms: Date.now(),
        },
      ],
      Date.now(),
    );

    const virtualFs = new Map([["/app/app.py", "x = 1\ny = 2\n"]]);
    let mbxLlmCalls = 0;
    const mbxFetch = async (url, init) => {
      const u = new URL(String(url));
      if (u.origin === "https://mabox.stub") {
        if (u.pathname === "/v1/command") {
          return new Response(JSON.stringify({ revision: 1 }), { status: 200 });
        }
        if (u.pathname === "/v1/exec") {
          return new Response(
            JSON.stringify({
              phase: "Succeeded",
              result: {
                exit_code: 0,
                stdout: Array.from(new TextEncoder().encode(bigStdout)),
                stderr: [],
              },
            }),
            { status: 200 },
          );
        }
        if (u.pathname.endsWith("/fs")) {
          const p = u.searchParams.get("path");
          if (init?.method === "PUT") {
            const bytes = init.body instanceof Uint8Array ? init.body : new TextEncoder().encode(String(init.body || ""));
            virtualFs.set(p, new TextDecoder().decode(bytes));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          if (!virtualFs.has(p)) return new Response("not found", { status: 404 });
          return new Response(virtualFs.get(p), { status: 200 });
        }
      }
      mbxLlmCalls += 1;
      const reqJson = JSON.parse(String(init?.body || "{}"));
      const toolNames = (reqJson.tools || []).map((t) => t.name);
      assert.ok(toolNames.includes("edit_file") && toolNames.includes("apply_patch"));
      assert.ok(toolNames.includes("grep_search") && toolNames.includes("glob_files"));
      assert.ok(toolNames.includes("ask_user"), "opt-in enable_ask_user must expose ask_user");

      if (mbxLlmCalls === 1) {
        return new Response(
          JSON.stringify({
            id: "msg_mbx_1",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "tool_use",
            usage: { input_tokens: 10, output_tokens: 10 },
            content: [{ type: "tool_use", id: "tu_big", name: "bash", input: { command: "seq 1 260" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (mbxLlmCalls === 2) {
        const lastMsgText = JSON.stringify(reqJson.messages.at(-1));
        assert.ok(lastMsgText.includes("/tmp/oma-tool-outputs/tu_big.txt"), "must report spilled output_file");
        assert.equal(virtualFs.get("/tmp/oma-tool-outputs/tu_big.txt"), bigStdout, "must spill lossless full output");
        return new Response(
          JSON.stringify({
            id: "msg_mbx_2",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "tool_use",
            usage: { input_tokens: 20, output_tokens: 20 },
            content: [
              {
                type: "tool_use",
                id: "tu_slice",
                name: "read_file",
                input: { path: "/tmp/oma-tool-outputs/tu_big.txt", start_line: 100, end_line: 101 },
              },
              {
                type: "tool_use",
                id: "tu_patch",
                name: "apply_patch",
                input: {
                  patch: "*** Begin Patch\n*** Update File: app.py\n@@\n x = 1\n-y = 2\n+y = 99\n*** End Patch",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const lastMsgText = JSON.stringify(reqJson.messages.at(-1));
      assert.ok(lastMsgText.includes(" 100| row-100: payload-line"));
      assert.equal(virtualFs.get("/app/app.py"), "x = 1\ny = 99\n");
      return new Response(
        JSON.stringify({
          id: "msg_mbx_3",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "tool_use",
          usage: { input_tokens: 15, output_tokens: 10 },
          content: [
            {
              type: "tool_use",
              id: "tu_ask",
              name: "ask_user",
              input: { question: "Deploy patched app.py?", options: ["yes", "no"] },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const mbxBackend = {
      ensureThread: (ts) => ensureThread(mbxDb, mbxKey.workspaceId, mbxKey.sessionId, mbxKey.threadId, ts),
      readThreadHeadAndLease: async () => ({
        head: await readThreadHead(mbxDb, mbxKey.workspaceId, mbxKey.sessionId, mbxKey.threadId),
        lease: await readThreadLease(mbxDb, mbxKey.workspaceId, mbxKey.sessionId, mbxKey.threadId),
      }),
      acquireLease: (exp, owner, ts, ttl) => casAcquireLease(mbxDb, mbxKey, exp, owner, ts, ttl),
      readSessionMeta: async () => ({
        config_json: JSON.stringify({
          shield_level: "Standard",
          mabox_sandbox_id: "sbx_test",
          workdir: "/app",
          enable_ask_user: true,
        }),
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        spec_json: JSON.stringify({ stream: false }),
      }),
      listHotEvents: async (afterSeq) => {
        const { results } = await mbxDb
          .prepare(
            "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC",
          )
          .bind(mbxKey.workspaceId, mbxKey.sessionId, mbxKey.threadId, afterSeq)
          .all();
        return (results ?? []).map((r) => ({
          ...r,
          thread_seq: Number(r.thread_seq),
          payload: decodeStoredEventPayload(r.payload_json),
        }));
      },
      insertUsageEvent: async () => {},
      commitRunnerEvents: (owner, epoch, evs, opts) =>
        casCommitRunnerEvents(mbxDb, mbxKey, owner, epoch, evs, opts),
      parkThreadForCalls: (owner, epoch, app, cons, open, ts) =>
        casParkThreadForCalls(mbxDb, mbxKey, owner, epoch, app, cons, open, ts),
      settleThread: (owner, epoch, app, cons, ts) =>
        casSettleThread(mbxDb, mbxKey, owner, epoch, app, cons, ts),
    };

    const mbxHttpPort = createHttpPort({ maxAttempts: 1, defaultTimeoutMs: 5000, maxInFlight: 4 });
    const mbxDrain = await drainIlvmControllerSteps(
      () =>
        executeIlvmEpisodeStep({
          key: mbxKey,
          backend: mbxBackend,
          dispatchWasm,
          httpPort: mbxHttpPort,
          fetchImpl: mbxFetch,
          env: {
            ANTHROPIC_API_KEY: "sk-ant-test-mabox",
            OPENMA_MABOX_ENDPOINT: "https://mabox.stub",
          },
          runtimeLabel: "cf-mabox-sota-test",
        }),
      4,
    );
    assert.equal(mbxLlmCalls, 3);
    assert.equal(mbxDrain.phase, "requires_action", "opt-in ask_user must park cleanly in requires_action");
    assert.equal(mbxDrain.parked_for_calls, 1);
  }

  // 17. Verify Cloud ILVM `http_idempotency_v1` (INV-S25 / INV-L25): D1 replay, 409 mismatch, concurrent InFlight 409, & Ambiguous fail-closed
  {
    const idemBody = {
      thread_id: "main",
      events: [{ type: "user.message", payload: { text: "Cloud idempotent payload" } }],
    };
    const i1 = await worker.fetch(
      new Request("https://cf.test/v1/sessions/sess_a/events", {
        method: "POST",
        headers: { ...jsonAuth, "idempotency-key": "cf_idem_k1" },
        body: JSON.stringify(idemBody),
      }),
      env,
      execCtx,
    );
    assert.equal(i1.status, 201);
    const i1Json = await i1.json();

    const i1Replay = await worker.fetch(
      new Request("https://cf.test/v1/sessions/sess_a/events", {
        method: "POST",
        headers: { ...jsonAuth, "idempotency-key": "cf_idem_k1" },
        body: JSON.stringify(idemBody),
      }),
      env,
      execCtx,
    );
    assert.equal(i1Replay.status, 201);
    assert.equal(i1Replay.headers.get("idempotency-replayed"), "true");
    const i1ReplayJson = await i1Replay.json();
    assert.equal(i1ReplayJson.events[0].event_id, i1Json.events[0].event_id);

    const i1Mismatch = await worker.fetch(
      new Request("https://cf.test/v1/sessions/sess_a/events", {
        method: "POST",
        headers: { ...jsonAuth, "idempotency-key": "cf_idem_k1" },
        body: JSON.stringify({
          thread_id: "main",
          events: [{ type: "user.message", payload: { text: "DIFFERENT BODY" } }],
        }),
      }),
      env,
      execCtx,
    );
    assert.equal(i1Mismatch.status, 409);
    assert.equal((await i1Mismatch.json()).error.code, "idempotency_key_conflict");

    // Concurrent InFlight TOCTOU guard + Ambiguous fail-closed seal over D1 outer table
    const { executeCloudIdempotent } = await import("./src/idempotency-port.mjs");
    const { createD1StoragePort } = await import("./src/d1-storage-port.mjs");
    const d1Port = createD1StoragePort(env);
    let releaseFirst;
    const firstEntered = new Promise((res) => {
      releaseFirst = res;
    });
    let allowFirstFinish;
    const firstFinishGate = new Promise((res) => {
      allowFirstFinish = res;
    });
    let raceSideEffects = 0;
    const pFirst = executeCloudIdempotent({
      store: d1Port.idempotency,
      workspaceId: "default",
      method: "POST",
      path: "/v1/sessions/sess_a/events",
      idemKey: "cf_idem_race",
      requestHash: "hash_race_1",
      executeEffect: async () => {
        raceSideEffects += 1;
        releaseFirst();
        await firstFinishGate;
        return { outcome: "commit", status: 201, body: { committed: true } };
      },
    });
    await firstEntered;
    const rConcurrent = await executeCloudIdempotent({
      store: d1Port.idempotency,
      workspaceId: "default",
      method: "POST",
      path: "/v1/sessions/sess_a/events",
      idemKey: "cf_idem_race",
      requestHash: "hash_race_1",
      executeEffect: async () => {
        raceSideEffects += 1;
        return { outcome: "commit", status: 201, body: { dup: true } };
      },
    });
    assert.equal(rConcurrent.status, 409);
    assert.equal(rConcurrent.headers.get("retry-after"), "1");
    assert.equal((await rConcurrent.json()).error.code, "idempotency_key_in_flight");
    allowFirstFinish();
    const rFirst = await pFirst;
    assert.equal(rFirst.status, 201);
    assert.equal(raceSideEffects, 1, "side effect must execute strictly once under concurrent race");

    // Ambiguous mutation seals `ambiguous` and blocks blind retry
    let ambRuns = 0;
    const rAmb = await executeCloudIdempotent({
      store: d1Port.idempotency,
      workspaceId: "default",
      method: "POST",
      path: "/v1/sessions/sess_a/events",
      idemKey: "cf_idem_ambig",
      requestHash: "hash_amb_1",
      executeEffect: async () => {
        ambRuns += 1;
        return { outcome: "ambiguous", status: 503, body: { error: { code: "db_timeout" } } };
      },
    });
    assert.equal(rAmb.status, 503);
    const rAmbRetry = await executeCloudIdempotent({
      store: d1Port.idempotency,
      workspaceId: "default",
      method: "POST",
      path: "/v1/sessions/sess_a/events",
      idemKey: "cf_idem_ambig",
      requestHash: "hash_amb_1",
      executeEffect: async () => {
        ambRuns += 1;
        return { outcome: "commit", status: 201, body: { bad: true } };
      },
    });
    assert.equal(rAmbRetry.status, 409);
    assert.equal((await rAmbRetry.json()).error.code, "idempotency_key_ambiguous");
    assert.equal(ambRuns, 1, "AmbiguousSealed must forbid blind replay");
  }

  // 18. Verify Cloud ILVM `sse_stream_server_v1` (INV-S26 / INV-L26): OneShotDrain, replay=0, and fail-closed read error
  {
    const { executeCloudSseOneShotDrain } = await import("./src/sse-server-port.mjs");
    const phases = [];
    const okSse = await executeCloudSseOneShotDrain({
      readBacklog: async () => [{ event_id: "ev_s1", event_type: "user.message", payload: { text: "hi" } }],
      onTransition: (_input, m) => phases.push(m.state.phase),
    });
    assert.equal(okSse.status, 200);
    assert.ok((await okSse.text()).includes("id: ev_s1"));
    assert.ok(phases.includes("DrainingBacklog") && phases.at(-1) === "Closed");

    const noReplayRes = await worker.fetch(
      new Request("https://cf.test/v1/sessions/sess_a/events/stream?replay=0", { headers: auth }),
      env,
      execCtx,
    );
    assert.equal(noReplayRes.status, 200);
    assert.equal(await noReplayRes.text(), "", "replay=0 without cursor must emit empty backlog");

    const errSse = await executeCloudSseOneShotDrain({
      readBacklog: async () => {
        throw Object.assign(new Error("r2 unavailable"), { status: 503, code: "cold_unavailable" });
      },
    });
    assert.equal(errSse.status, 503);
    assert.equal((await errSse.json()).error.code, "cold_unavailable");
  }

  // 19. Verify Cloud ILVM `outbound_http_retry_v1` (INV-S29 / INV-L29): NonIdempotent fail-closed Ambiguous + permit release + SafeIdempotent retry
  {
    const { createHttpPort } = await import("./src/http-port.mjs");
    const port = createHttpPort({ maxAttempts: 3, defaultTimeoutMs: 500, maxInFlight: 1 });
    let nonIdemCalls = 0;
    const seenPhases = [];
    await assert.rejects(
      () =>
        port.executeHttpRequest(
          { url: "https://mcp.test/tools/call", method: "POST", body: { name: "transfer" } },
          {
            onTransition: (m) => seenPhases.push(m.state.phase),
            fetchImpl: async () => {
              nonIdemCalls += 1;
              throw new Error("socket hang up");
            },
          },
        ),
      (err) => err && err.ambiguous === true && err.code === "outbound_http_ambiguous" && err.attempts === 1,
    );
    assert.equal(nonIdemCalls, 1, "NonIdempotent POST must execute at most once on transport ambiguity");
    assert.equal(seenPhases.at(-1), "FailedAmbiguous");
    assert.ok(!seenPhases.includes("BackingOff"), "NonIdempotent POST must NEVER enter BackingOff");

    // Verify semaphore permit (maxInFlight=1) was released and Idempotency-Key POST retries 503 cleanly
    let safeCalls = 0;
    const retryOk = await port.executeHttpRequest(
      {
        url: "https://mcp.test/tools/call",
        method: "POST",
        headers: { "idempotency-key": "cf-idem-1" },
        body: { name: "transfer" },
      },
      {
        fetchImpl: async () => {
          safeCalls += 1;
          if (safeCalls === 1) return new Response("503", { status: 503 });
          return new Response('{"ok":true}', { status: 200 });
        },
      },
    );
    assert.equal(safeCalls, 2);
    assert.equal(retryOk.attempts, 2);
  }

  // 20. Verify Cloud Reverse Tunnels & mTLS CA Lifecycle (`INV-S30`, `INV-L30`, `INV-SEC6`)
  {
    const createTnl = await worker.fetch(
      new Request("https://cf.test/v1/tunnels", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ display_name: "CF Edge Tunnel" }),
      }),
      env,
      execCtx,
    );
    assert.equal(createTnl.status, 201);
    const tnl = await createTnl.json();
    assert.equal(tnl.type, "tunnel");
    assert.equal(tnl.display_name, "CF Edge Tunnel");

    const rev1 = await (
      await worker.fetch(
        new Request(`https://cf.test/v1/tunnels/${tnl.id}/reveal_token`, {
          method: "POST",
          headers: auth,
        }),
        env,
        execCtx,
      )
    ).json();
    assert.ok(rev1.tunnel_token.startsWith("tnl_tok_"));

    const rot1 = await (
      await worker.fetch(
        new Request(`https://cf.test/v1/tunnels/${tnl.id}/rotate_token`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ reason: "cf-rotation" }),
        }),
        env,
        execCtx,
      )
    ).json();
    assert.notEqual(rot1.tunnel_token, rev1.tunnel_token);
    assert.equal(rot1.token_generation, 2);

    const vOld = await (
      await worker.fetch(
        new Request(`https://cf.test/v1/tunnels/${tnl.id}/verify_token`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ tunnel_token: rev1.tunnel_token }),
        }),
        env,
        execCtx,
      )
    ).json();
    assert.equal(vOld.valid, false);

    const vNew = await (
      await worker.fetch(
        new Request(`https://cf.test/v1/tunnels/${tnl.id}/verify_token`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ tunnel_token: rot1.tunnel_token }),
        }),
        env,
        execCtx,
      )
    ).json();
    assert.equal(vNew.valid, true);

    const badPrivCert = await worker.fetch(
      new Request(`https://cf.test/v1/tunnels/${tnl.id}/certificates`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          ca_certificate_pem: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----",
        }),
      }),
      env,
      execCtx,
    );
    assert.equal(badPrivCert.status, 400);

    const goodCertRes = await worker.fetch(
      new Request(`https://cf.test/v1/tunnels/${tnl.id}/certificates`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          ca_certificate_pem: "-----BEGIN CERTIFICATE-----\nMAA=\n-----END CERTIFICATE-----\n",
        }),
      }),
      env,
      execCtx,
    );
    assert.equal(goodCertRes.status, 201);
    const goodCert = await goodCertRes.json();
    assert.equal(goodCert.fingerprint.length, 64);

    const archTnl = await worker.fetch(
      new Request(`https://cf.test/v1/tunnels/${tnl.id}/archive`, {
        method: "POST",
        headers: auth,
      }),
      env,
      execCtx,
    );
    assert.equal(archTnl.status, 200);
    assert.equal(
      (
        await worker.fetch(
          new Request(`https://cf.test/v1/tunnels/${tnl.id}/reveal_token`, {
            method: "POST",
            headers: auth,
          }),
          env,
          execCtx,
        )
      ).status,
      409,
    );
  }

  // 21. Verify Cloud OpenMatter Proactive Deployments & Runs (`INV-S31`, `INV-L31`)
  {
    const createDep = await worker.fetch(
      new Request("https://cf.test/v1/deployments", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          name: "CF Nightly Matter Patrol",
          agent: agt.agent_id,
          environment_id: "env_cf_default",
          schedule: { type: "cron", expression: "*/30 * * * *", timezone: "UTC" },
          channel_binding: { platform: "slack", external_thread_id: "C_OPS_1" },
          initial_events: [
            { type: "user.message", payload: { text: "Check Cloudflare Workers status" } },
          ],
        }),
      }),
      env,
      execCtx,
    );
    assert.equal(createDep.status, 201);
    const dep = await createDep.json();
    assert.equal(dep.type, "deployment");
    assert.equal(dep.bond, "openmatter");

    const runRes = await worker.fetch(
      new Request(`https://cf.test/v1/bonds/matter/deployments/${dep.id}/run`, {
        method: "POST",
        headers: auth,
      }),
      env,
      execCtx,
    );
    assert.equal(runRes.status, 200);
    const run = await runRes.json();
    assert.equal(run.type, "deployment_run");
    assert.equal(run.status, "launched");
    assert.ok(run.session_id.startsWith("sess_"));

    const pauseRes = await worker.fetch(
      new Request(`https://cf.test/v1/deployments/${dep.id}/pause`, { method: "POST", headers: auth }),
      env,
      execCtx,
    );
    assert.equal((await pauseRes.json()).status, "paused");
    assert.equal(
      (
        await worker.fetch(
          new Request(`https://cf.test/v1/deployments/${dep.id}/run`, { method: "POST", headers: auth }),
          env,
          execCtx,
        )
      ).status,
      409,
    );
    const unpauseRes = await worker.fetch(
      new Request(`https://cf.test/v1/deployments/${dep.id}/unpause`, { method: "POST", headers: auth }),
      env,
      execCtx,
    );
    assert.equal((await unpauseRes.json()).status, "active");

    const tickRes = await worker.fetch(
      new Request("https://cf.test/v1/bonds/matter/deployments/tick", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ now_ms: Date.now() + 3_600_000 }),
      }),
      env,
      execCtx,
    );
    const tick = await tickRes.json();
    assert.equal(tick.triggered_runs.length, 1);

    const archDep = await worker.fetch(
      new Request(`https://cf.test/v1/deployments/${dep.id}/archive`, { method: "POST", headers: auth }),
      env,
      execCtx,
    );
    assert.ok((await archDep.json()).archived_at);
    assert.equal(
      (
        await worker.fetch(
          new Request(`https://cf.test/v1/deployments/${dep.id}/unpause`, { method: "POST", headers: auth }),
          env,
          execCtx,
        )
      ).status,
      409,
    );

    const runs = await (
      await worker.fetch(
        new Request(`https://cf.test/v1/deployment_runs?deployment_id=${dep.id}`, { headers: auth }),
        env,
        execCtx,
      )
    ).json();
    assert.equal(runs.data.length, 2);
  }

  // 22. Verify Cloud Dreams Memory Consolidation & INV-S12 Redaction Exclusion (`INV-S32`, `INV-L32`)
  {
    const msRes = await worker.fetch(
      new Request("https://cf.test/v1/memory-stores", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ name: "CF Dream Source" }),
      }),
      env,
      execCtx,
    );
    assert.equal(msRes.status, 201);
    const ms = await msRes.json();

    await worker.fetch(
      new Request(`https://cf.test/v1/memory-stores/${ms.store_id}/memories`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ path: "ops/cf-runbook.md", content: "Use SessionDO sharding" }),
      }),
      env,
      execCtx,
    );
    const piiWr = await (
      await worker.fetch(
        new Request(`https://cf.test/v1/memory-stores/${ms.store_id}/memories`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ path: "secrets/cf-pii.md", content: "CF_REDACTED_TOKEN_999" }),
        }),
        env,
        execCtx,
      )
    ).json();
    const redRes = await worker.fetch(
      new Request(
        `https://cf.test/v1/memory-stores/${ms.store_id}/versions/${piiWr.version.version_id}/redact`,
        { method: "POST", headers: auth },
      ),
      env,
      execCtx,
    );
    assert.equal(redRes.status, 200);

    const drmCreate = await worker.fetch(
      new Request("https://cf.test/v1/dreams", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          inputs: [{ type: "memory_store", memory_store_id: ms.store_id }],
          model: "local-demo",
          instructions: "Keep sharding decisions",
        }),
      }),
      env,
      execCtx,
    );
    assert.equal(drmCreate.status, 201);
    const drm = await drmCreate.json();
    assert.equal(drm.status, "pending");

    // Archiving while pending MUST fail 409 (`INV-S32`)
    assert.equal(
      (
        await worker.fetch(
          new Request(`https://cf.test/v1/dreams/${drm.id}/archive`, {
            method: "POST",
            headers: auth,
          }),
          env,
          execCtx,
        )
      ).status,
      409,
    );

    const drmRun = await (
      await worker.fetch(
        new Request(`https://cf.test/v1/dreams/${drm.id}/run`, { method: "POST", headers: auth }),
        env,
        execCtx,
      )
    ).json();
    assert.equal(drmRun.status, "completed");
    const outStoreId = drmRun.outputs[0].memory_store_id;
    const outMems = await (
      await worker.fetch(
        new Request(`https://cf.test/v1/memory-stores/${outStoreId}/memories`, { headers: auth }),
        env,
        execCtx,
      )
    ).json();
    assert.deepEqual(
      outMems.data.map((m) => m.path),
      ["ops/cf-runbook.md"],
      "INV-S12/INV-S32: Cloud Dreams must include live memory and exclude redacted tombstone",
    );

    // Canceling completed dream -> 409; archiving completed dream -> 200
    assert.equal(
      (
        await worker.fetch(
          new Request(`https://cf.test/v1/dreams/${drm.id}/cancel`, {
            method: "POST",
            headers: auth,
          }),
          env,
          execCtx,
        )
      ).status,
      409,
    );
    const drmArch = await (
      await worker.fetch(
        new Request(`https://cf.test/v1/dreams/${drm.id}/archive`, {
          method: "POST",
          headers: auth,
        }),
        env,
        execCtx,
      )
    ).json();
    assert.ok(drmArch.archived_at);

    // Pending -> cancel -> archive
    const drm2 = await (
      await worker.fetch(
        new Request("https://cf.test/v1/dreams", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({
            inputs: [{ type: "memory_store", memory_store_id: ms.store_id }],
            model: "local-demo",
          }),
        }),
        env,
        execCtx,
      )
    ).json();
    const drm2Can = await (
      await worker.fetch(
        new Request(`https://cf.test/v1/dreams/${drm2.id}/cancel`, {
          method: "POST",
          headers: auth,
        }),
        env,
        execCtx,
      )
    ).json();
    assert.equal(drm2Can.status, "canceled");
    assert.equal(
      (
        await worker.fetch(
          new Request(`https://cf.test/v1/dreams/${drm2.id}/archive`, {
            method: "POST",
            headers: auth,
          }),
          env,
          execCtx,
        )
      ).status,
      200,
    );
  }

  console.log(
    `OK Cloudflare ADR 0019 SessionDO SQLite sharding verified | shards=${env.SESSION_DO.shards.size} | d1_hot_rows=0 | r2_objects=${r2.map.size} | cas_ms=${cas.elapsed_ms}ms | wake_stitch=[1..8] | d1_fallback=ok | kernel_crud=ok | threads_crud=ok | outcomes=ok | oss_first_compact_window=ok | cma_v1_parity=ok | gov_and_workflows=ok | auth_shells=ok | cloud_inline_tools=ok | mabox_spill_sota_tools=ok | http_idempotency_ilvm=ok | sse_stream_server_ilvm=ok | outbound_http_retry_ilvm=ok | tunnels_ilvm=ok | matter_deployments_ilvm=ok | dreams_ilvm=ok`,
  );
}

main().catch((err) => {
  console.error("LOCAL CLOUDFLARE SHARD TEST FAILED:", err);
  process.exit(1);
});
