import { createDispatchedManagedEnvironmentWorker } from "../../managed-runtime-host/src/dispatched-environment-worker";
import { beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type {
  EnvironmentWorkRecord,
  StoredEnvironmentWork,
} from "@open-managed-agents/environment-work-store";
import {
  applyEnvironmentWorkItemRecord,
  checkEnvironmentWorkPoolInvariants,
  environmentWorkKey,
  isCurrentEnvironmentWorkClaim,
  toEnvironmentWorkItemRecord,
  transitionEnvironmentWorkAcknowledge,
  transitionEnvironmentWorkHeartbeat,
  transitionEnvironmentWorkStop,
  type EnvironmentWorkItemRecord,
} from "@open-managed-agents/environment-work-store";
import { MemoryEnvironmentWorkStore } from "../../environment-work-store-memory/src";
import {
  createBetterSqlite3SqlClient,
  type SqlClient,
} from "@open-managed-agents/sql-client";
import {
  SqlEnvironmentWorkStore,
  type EnvironmentWorkSecretCipher,
} from "../src";
import {
  buildWorkTokenSessionDocument,
  workTokenSqlConformance,
} from "./work-token-conformance";

const DIFF_SEEDS = Math.max(1, Number.parseInt(process.env.OMA_FVDD_DIFF_SEEDS ?? "25", 10) || 25);

const SCHEMA_SQL = `
CREATE TABLE managed_environment_work (
  workspace_id text NOT NULL,
  environment_id text NOT NULL,
  id text NOT NULL,
  session_id text,
  document text NOT NULL,
  sealed_secret text NOT NULL,
  claim_at integer,
  claim_worker_id text,
  claim_generation integer NOT NULL DEFAULT 0,
  heartbeat_ttl_seconds integer NOT NULL,
  revision integer NOT NULL,
  state text NOT NULL,
  created_at integer NOT NULL,
  runtime_publication_json text,
  sandbox_token_hashes text,
  sealed_egress_ca text,
  work_token_hash text,
  work_token_expires_at integer,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX idx_managed_environment_work_queue
  ON managed_environment_work (workspace_id, environment_id, state, claim_at, created_at, id);
CREATE TABLE managed_environment_work_workers (
  workspace_id text NOT NULL,
  environment_id text NOT NULL,
  worker_id text NOT NULL,
  last_polled_at integer NOT NULL,
  PRIMARY KEY (workspace_id, environment_id, worker_id)
);
`;

const cipher: EnvironmentWorkSecretCipher = {
  seal: async ({ plaintext }) => ({ ciphertext: `sealed:${plaintext}` }),
  open: async ({ ciphertext }) => ({ plaintext: ciphertext.slice(7) }),
};

const record: EnvironmentWorkRecord = {
  work: {
    id: "work_01",
    acknowledgedAt: null,
    createdAt: "2026-08-26T09:10:00.000Z",
    data: { type: "session", id: "session_01" },
    environmentId: "env_self_01",
    latestHeartbeatAt: null,
    metadata: { shard: "a" },
    startedAt: null,
    state: "queued",
    stopRequestedAt: null,
    stoppedAt: null,
  },
  secret: {
    sessionsToken: "sk-ant-req-session-token",
    apiBaseUrl: "https://openma.test",
  },
  claim: null,
  heartbeatTtlSeconds: 90,
};

describe("SqlEnvironmentWorkStore atomic Session ensure", () => {
  it("fails closed for a missing or archived Session and rolls back an ambiguous consumer set", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    await sql.exec(SCHEMA_SQL + "CREATE TABLE managed_sessions (workspace_id text, id text, revision integer, document text, PRIMARY KEY(workspace_id,id));");
    const store = new SqlEnvironmentWorkStore(sql, cipher);
    const input = { workspaceId: "workspace_01", record };
    await expect(store.ensureSession(input)).rejects.toThrow("Session not found");
    await sql.prepare("INSERT INTO managed_sessions VALUES (?, ?, 1, ?)")
      .bind(input.workspaceId, "session_01", JSON.stringify({ environmentId: record.work.environmentId, archivedAt: "2026-11-10T00:00:00.000Z" })).run();
    await expect(store.ensureSession(input)).rejects.toThrow("cannot accept Work");
    expect(await store.list({ workspaceId: input.workspaceId, environmentId: record.work.environmentId, limit: 10 })).toEqual([]);
    await sql.prepare("UPDATE managed_sessions SET document = ?").bind(JSON.stringify({ environmentId: record.work.environmentId, archivedAt: null })).run();
    await store.insert(input);
    await store.insert({ ...input, record: { ...record, work: { ...record.work, id: "duplicate" } } });
    await expect(store.ensureSession({ ...input, record: { ...record, work: { ...record.work, id: "candidate" } } })).rejects.toThrow("ambiguous");
    expect(await sql.prepare("SELECT revision FROM managed_sessions").first()).toEqual({ revision: 1 });
    expect(await store.list({ workspaceId: input.workspaceId, environmentId: record.work.environmentId, limit: 10 })).toHaveLength(2);
  });

  it.each(["queued", "starting", "active", "stopping", "stopped"] as const)("two connections reuse only consumable Work (%s) without touching the old claim", async state => {
    const base = join(process.cwd(), ".test-artifacts");
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(join(base, "work-ensure-"));
    try {
      const left = await createBetterSqlite3SqlClient(join(directory, "work.db"));
      const right = await createBetterSqlite3SqlClient(join(directory, "work.db"));
      await left.exec(SCHEMA_SQL +         "CREATE TABLE managed_sessions (workspace_id text, id text, revision integer, document text, PRIMARY KEY(workspace_id,id));");
      for (const workspaceId of ["workspace_01", "workspace_other"]) await left.prepare("INSERT INTO managed_sessions VALUES (?, ?, 1, ?)")
        .bind(workspaceId, "session_01", JSON.stringify({ environmentId: record.work.environmentId, archivedAt: null })).run();
      const a = new SqlEnvironmentWorkStore(left, cipher);
      const b = new SqlEnvironmentWorkStore(right, cipher);
      const original = await a.insert({ workspaceId: "workspace_01", record: {
        ...record, work: { ...record.work, state }, claim: { claimedAt: record.work.createdAt, workerId: "old", generation: 7 },
      } });
      const input = (id: string) => ({ workspaceId: "workspace_01", record: { ...record, work: { ...record.work, id } } });
      const [first, second] = await Promise.all([a.ensureSession!(input("new_a")), b.ensureSession!(input("new_b"))]);
      expect(first.work.id).toBe(second.work.id);
      const reusable = state === "queued" || state === "starting" || state === "active";
      expect(first.work.id === record.work.id).toBe(reusable);
      expect(await a.list({ workspaceId: "workspace_01", environmentId: record.work.environmentId, limit: 10 })).toHaveLength(reusable ? 1 : 2);
      expect(await a.find({ workspaceId: "workspace_01", environmentId: record.work.environmentId, workId: record.work.id })).toEqual(original);
      const other = await b.ensureSession!({ ...input("other"), workspaceId: "workspace_other" });
      expect(other.work.id).toBe("other");
      if (!reusable) {
        await a.replace({ workspaceId: "workspace_01", environmentId: record.work.environmentId, workId: original.work.id,
          expectedRevision: original.revision, next: { ...original, work: { ...original.work, state: "stopped" }, claim: null } });
        expect(await b.find({ workspaceId: "workspace_01", environmentId: record.work.environmentId, workId: first.work.id })).toEqual(first);
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe("SqlEnvironmentWorkStore", () => {
  let client: SqlClient;
  let persistence: SqlEnvironmentWorkStore;

  beforeEach(async () => {
    client = await createBetterSqlite3SqlClient(":memory:");
    await client.exec(SCHEMA_SQL);
    persistence = new SqlEnvironmentWorkStore(client, cipher);
  });

  it("stores a complete work record with its credential encrypted at rest", async () => {
    await expect(
      persistence.insert({ workspaceId: "workspace_01", record }),
    ).resolves.toEqual({ ...record, revision: 1 });

    const row = await client
      .prepare(
        `SELECT document, sealed_secret
           FROM managed_environment_work
          WHERE workspace_id = ? AND id = ?`,
      )
      .bind("workspace_01", "work_01")
      .first<{ document: string; sealed_secret: string }>();
    expect(row?.document).not.toContain("sk-ant-req-session-token");
    expect(row?.sealed_secret).toContain("sealed:");

    await expect(
      persistence.find({
        workspaceId: "workspace_01",
        environmentId: "env_self_01",
        workId: "work_01",
      }),
    ).resolves.toEqual({ ...record, revision: 1 });
    await expect(
      persistence.findActiveSession({
        workspaceId: "workspace_01",
        sessionId: "session_01",
      }),
    ).resolves.toEqual({ ...record, revision: 1 });
    await expect(
      persistence.list({
        workspaceId: "workspace_01",
        environmentId: "env_self_01",
        limit: 10,
      }),
    ).resolves.toEqual([{ ...record, revision: 1 }]);
  });

  it("claims one queued item atomically and reports delivery/worker statistics", async () => {
    await persistence.insert({ workspaceId: "workspace_01", record });

    const claimed = await persistence.claimAvailable({
      workspaceId: "workspace_01",
      environmentId: "env_self_01",
      claimedAt: "2026-08-26T09:20:00.000Z",
      reclaimBefore: "2026-08-26T09:19:55.000Z",
      workerId: "worker_01",
      heartbeatTtlSeconds: 90,
    });
    expect(claimed).toEqual({
      type: "claimed",
      record: {
        ...record,
        claim: {
          claimedAt: "2026-08-26T09:20:00.000Z",
          workerId: "worker_01",
          generation: 1,
        },
        revision: 2,
      },
    });
    await expect(
      persistence.claimAvailable({
        workspaceId: "workspace_01",
        environmentId: "env_self_01",
        claimedAt: "2026-08-26T09:20:01.000Z",
        reclaimBefore: "2026-08-26T09:19:56.000Z",
        workerId: "worker_01",
        heartbeatTtlSeconds: 90,
      }),
    ).resolves.toEqual({ type: "empty" });
    await expect(
      persistence.queueStats({
        workspaceId: "workspace_01",
        environmentId: "env_self_01",
        workerActiveSince: "2026-08-26T09:19:30.000Z",
      }),
    ).resolves.toEqual({
      depth: 0,
      oldestQueuedAt: "2026-08-26T09:10:00.000Z",
      pending: 1,
      workersPolling: 1,
    });
  });

  it("replaces under CAS and reports the actual conflicting revision", async () => {
    const inserted = await persistence.insert({
      workspaceId: "workspace_01",
      record,
    });
    const next: EnvironmentWorkRecord = {
      ...record,
      work: { ...record.work, metadata: { shard: "b" } },
    };
    const replaced = await persistence.replace({
      workspaceId: "workspace_01",
      environmentId: "env_self_01",
      workId: "work_01",
      expectedRevision: inserted.revision,
      next,
    });
    expect(replaced).toEqual({
      type: "replaced",
      record: { ...next, revision: 2 },
    });
    await expect(
      persistence.replace({
        workspaceId: "workspace_01",
        environmentId: "env_self_01",
        workId: "work_01",
        expectedRevision: 1,
        next,
      }),
    ).resolves.toEqual({ type: "revision_conflict", actualRevision: 2 });
  });

  it.each([
    {
      state: "starting" as const,
      acknowledgedAt: "2026-08-26T09:20:00.000Z",
      latestHeartbeatAt: null,
      startedAt: null,
    },
    {
      state: "active" as const,
      acknowledgedAt: "2026-08-26T09:19:00.000Z",
      latestHeartbeatAt: "2026-08-26T09:20:00.000Z",
      startedAt: "2026-08-26T09:19:01.000Z",
    },
  ])("atomically requeues an expired $state lease for one replacement worker", async (lifecycle) => {
    const expired: EnvironmentWorkRecord = {
      ...record,
      work: { ...record.work, ...lifecycle },
      claim: {
        claimedAt: "2026-08-26T09:20:00.000Z",
        workerId: "worker_dead",
        generation: 1,
      },
      heartbeatTtlSeconds: 30,
    };
    await persistence.insert({ workspaceId: "workspace_01", record: expired });

    const [first, second] = await Promise.all([
      persistence.claimAvailable({
        workspaceId: "workspace_01",
        environmentId: "env_self_01",
        claimedAt: "2026-08-26T09:20:30.001Z",
        reclaimBefore: "2026-08-26T09:20:25.001Z",
        workerId: "worker_replacement_a",
        heartbeatTtlSeconds: 90,
      }),
      persistence.claimAvailable({
        workspaceId: "workspace_01",
        environmentId: "env_self_01",
        claimedAt: "2026-08-26T09:20:30.001Z",
        reclaimBefore: "2026-08-26T09:20:25.001Z",
        workerId: "worker_replacement_b",
        heartbeatTtlSeconds: 90,
      }),
    ]);

    expect([first.type, second.type].sort()).toEqual(["claimed", "empty"]);
    const winner = first.type === "claimed" ? first.record : second.type === "claimed" ? second.record : null;
    expect(winner).toMatchObject({
      work: {
        acknowledgedAt: null,
        latestHeartbeatAt: null,
        startedAt: null,
        state: "queued",
      },
      claim: {
        claimedAt: "2026-08-26T09:20:30.001Z",
        generation: 2,
      },
      heartbeatTtlSeconds: 90,
      revision: 2,
    });
    await expect(persistence.find({
      workspaceId: "workspace_01",
      environmentId: "env_self_01",
      workId: "work_01",
    })).resolves.toMatchObject({
      work: { state: "queued", latestHeartbeatAt: null },
      revision: 2,
    });
  });
});

// Minimal scheduler reproduction: real SQL selection + production drain, no
// provider substitute is claimed as live-provider acceptance.
it("does not starve newer Work behind a repeatedly rejected reservation across 22 minutes", async () => {
  const sql = await createBetterSqlite3SqlClient(":memory:");
  await sql.exec(SCHEMA_SQL);
  const store = new SqlEnvironmentWorkStore(sql, cipher);
  const workspaceId = "diagnostic-workspace";
  const environmentId = record.work.environmentId;
  await store.insert({ workspaceId, record });
  await store.insert({ workspaceId, record: { ...record, work: { ...record.work, id: "newer-work", data: { type: "session", id: "newer-session" }, createdAt: "2026-08-26T09:10:01.000Z" } } });
  let now = Date.parse("2026-08-26T09:11:00.000Z");
  const dispatched: string[] = [];
  const worker = createDispatchedManagedEnvironmentWorker({
    environmentId, workspaceId, environmentKey: "fixture-only", workerId: "diagnostic-worker", maxWorkItemsPerDrain: 8,
    client: { baseURL: "https://fixture.invalid", beta: { webhooks: { unwrap: () => ({ type: "event", id: "diagnostic-wake", data: { type: "session.status_run_started", workspace_id: workspaceId } }) } },
      withOptions: () => ({ beta: { environments: { work: {
        async poll() {
          const result = await store.claimAvailable({ workspaceId, environmentId, claimedAt: new Date(now).toISOString(), reclaimBefore: new Date(now - 5000).toISOString(), workerId: "diagnostic-worker", heartbeatTtlSeconds: 90 });
          if (result.type === "empty") return null;
          return { id: result.record.work.id, environment_id: environmentId, data: result.record.work.data, secret: "fixture-only" } as never;
        }, async stop() {} } } } }) },
    dispatch: { descriptor: () => ({ provider: "diagnostic", version: "1", strategy: "poll_unacked_then_dispatch" }), async dispatch({ work }) { dispatched.push(work.id); if (work.id === record.work.id) throw new Error("provider dispatch rejected"); } },
  });
  for (let minute = 0; minute <= 22; minute++) {
    const pending: Promise<void>[] = [];
    expect(worker.handleWebhook({ body: "fixture", headers: {}, waitUntil: p => pending.push(p) }).type).toBe("triggered");
    await Promise.all(pending);
    now += 60000;
  }
  expect(dispatched[0]).toBe(record.work.id);
  expect(dispatched[1]).toBe("newer-work");
  expect(dispatched.filter(id => id === record.work.id).length).toBeGreaterThan(1);
  const newer = await store.find({ workspaceId, environmentId, workId: "newer-work" });
  expect(newer?.claim?.generation).toBeGreaterThan(0);
  expect(newer?.work.state).toBe("queued");
});

it("listClaimableWakeups selects unclaimed/reclaimable queued and lease-expired starting/active work only", async () => {
  const sql = await createBetterSqlite3SqlClient(":memory:");
  await sql.exec(
    SCHEMA_SQL +
    "CREATE TABLE managed_sessions (workspace_id text, id text, archived_at integer, PRIMARY KEY(workspace_id, id));",
  );
  const store = new SqlEnvironmentWorkStore(sql, cipher);
  for (const sid of [
    "s_queued_unclaimed",
    "s_queued_expired",
    "s_queued_fresh",
    "s_active_expired",
    "s_starting_expired",
    "s_active_fresh",
    "s_stopping_expired",
    "s_stopped_expired",
    "s_archived",
  ]) {
    await sql.prepare("INSERT INTO managed_sessions VALUES ('ws', ?, ?)").bind(sid, sid === "s_archived" ? 1 : null).run();
  }
  const nowMs = Date.parse("2026-08-26T10:00:00.000Z");
  const expiredClaimAt = new Date(nowMs - 100_000).toISOString();
  const freshClaimAt = new Date(nowMs - 10_000).toISOString();
  const baseWork = (id: string, sid: string, state: StoredEnvironmentWork["work"]["state"], claimAt: string | null) => ({
    workspaceId: "ws",
    record: {
      ...record,
      work: { ...record.work, id, state, data: { type: "session" as const, id: sid }, createdAt: new Date(nowMs - 200_000).toISOString() },
      claim: claimAt ? { claimedAt: claimAt, workerId: "w", generation: 1 } : null,
      heartbeatTtlSeconds: 90,
    },
  });
  await store.insert(baseWork("w_active_expired", "s_active_expired", "active", expiredClaimAt));
  await store.insert(baseWork("w_starting_expired", "s_starting_expired", "starting", expiredClaimAt));
  await store.insert(baseWork("w_queued_expired", "s_queued_expired", "queued", expiredClaimAt));
  await store.insert(baseWork("w_queued_unclaimed", "s_queued_unclaimed", "queued", null));
  await store.insert(baseWork("w_queued_fresh", "s_queued_fresh", "queued", freshClaimAt));
  await store.insert(baseWork("w_active_fresh", "s_active_fresh", "active", freshClaimAt));
  await store.insert(baseWork("w_stopping_expired", "s_stopping_expired", "stopping", expiredClaimAt));
  await store.insert(baseWork("w_stopped_expired", "s_stopped_expired", "stopped", expiredClaimAt));
  await store.insert(baseWork("w_archived", "s_archived", "active", expiredClaimAt));

  const wakeups = await store.listClaimableWakeups({
    now: new Date(nowMs).toISOString(),
    reclaimBefore: new Date(nowMs - 60_000).toISOString(),
    limit: 20,
  });
  expect(wakeups.map(w => [w.workId, w.state])).toEqual([
    ["w_queued_unclaimed", "queued"],
    ["w_active_expired", "active"],
    ["w_queued_expired", "queued"],
    ["w_starting_expired", "starting"],
  ]);
});

describe("Slot 5 Differential Oracle: SqlEnvironmentWorkStore vs MemoryEnvironmentWorkStore", () => {
  it("preserves INV-S8, INV-L5, and exact store/bearer parity across 25 seeded sequences", async () => {
    let seedState = 0x4e770123;
    const nextRand = (max: number) => {
      seedState = (seedState + 0x6d2b79f5) | 0;
      let t = Math.imul(seedState ^ (seedState >>> 15), 1 | seedState);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * max);
    };
    const pick = <T,>(items: readonly T[]): T => items[nextRand(items.length)]!;

    const ORACLE_SCHEMA = SCHEMA_SQL
      + "CREATE TABLE managed_sessions (workspace_id text NOT NULL, id text NOT NULL, revision integer NOT NULL, document text NOT NULL, archived_at integer, PRIMARY KEY (workspace_id, id));";

    const sessionIds = ["sess_1", "sess_2", "sess_3"] as const;
    const envForSession = (sessionId: string) => (sessionId === "sess_3" ? "env_2" : "env_1");

    for (let seed = 1; seed <= DIFF_SEEDS; seed++) {
      const sql = await createBetterSqlite3SqlClient(":memory:");
      await sql.exec(ORACLE_SCHEMA);
      const workspaceId = `ws_ew_oracle_${seed}`;
      for (const sid of sessionIds) {
        await sql.prepare("INSERT INTO managed_sessions VALUES (?, ?, 1, ?, NULL)")
          .bind(workspaceId, sid, JSON.stringify({ environmentId: envForSession(sid), archivedAt: null }))
          .run();
      }

      const sqlStore = new SqlEnvironmentWorkStore(sql, cipher);
      const memStore = new MemoryEnvironmentWorkStore();
      const knownWorks: Array<{ environmentId: string; workId: string; sessionId: string }> = [];
      let clockMs = Date.parse("2026-08-26T10:00:00.000Z");
      let workSeq = 0;

      const syncCheck = async (label: string) => {
        const nowIso = new Date(clockMs).toISOString();
        const reclaimBeforeIso = new Date(clockMs - 5_000).toISOString();
        const workerActiveSince = new Date(clockMs - 30_000).toISOString();
        const poolItems = new Map<string, EnvironmentWorkItemRecord>();

        for (const loc of knownWorks) {
          const [mFind, sFind] = await Promise.all([
            memStore.find({ workspaceId, ...loc }),
            sqlStore.find({ workspaceId, ...loc }),
          ]);
          expect(sFind, `seed=${seed} ${label} find(${loc.workId})`).toEqual(mFind);
          if (sFind !== null) {
            poolItems.set(
              environmentWorkKey(workspaceId, loc.environmentId, loc.workId),
              toEnvironmentWorkItemRecord(workspaceId, sFind),
            );
            // Verify ADR 0005 bearer authorization parity across ack / work_control / session_access.
            const gen = Math.max(1, sFind.claim?.generation ?? 1);
            const bearerBase = {
              workspaceId,
              environmentId: loc.environmentId,
              sessionId: loc.sessionId,
              workId: loc.workId,
              claimedAt: sFind.claim?.claimedAt ?? nowIso,
              generation: gen,
              token: sFind.secret.sessionsToken,
            };
            const depsNow = () => new Date(clockMs);
            for (const probe of [
              { method: "POST", path: `/v1/environments/${loc.environmentId}/work/${loc.workId}/ack` },
              { method: "POST", path: `/v1/environments/${loc.environmentId}/work/${loc.workId}/heartbeat` },
              { method: "POST", path: `/v1/sessions/${loc.sessionId}/events` },
            ]) {
              const [mAuth, sAuth] = await Promise.all([
                isCurrentEnvironmentWorkClaim({ store: memStore, now: depsNow }, { ...bearerBase, ...probe }),
                isCurrentEnvironmentWorkClaim({ store: sqlStore, now: depsNow }, { ...bearerBase, ...probe }),
              ]);
              expect(sAuth, `seed=${seed} ${label} bearer(${loc.workId}, ${probe.path})`).toBe(mAuth);
            }
          }
        }

        expect(
          checkEnvironmentWorkPoolInvariants({ items: poolItems, workerPolls: new Map() }),
          `seed=${seed} ${label} invariants`,
        ).toEqual([]);

        for (const sid of sessionIds) {
          const [mAct, sAct] = await Promise.all([
            memStore.findActiveSession({ workspaceId, sessionId: sid }),
            sqlStore.findActiveSession({ workspaceId, sessionId: sid }),
          ]);
          expect(sAct, `seed=${seed} ${label} findActiveSession(${sid})`).toEqual(mAct);
        }

        for (const envId of ["env_1", "env_2"] as const) {
          const [mList, sList, mStats, sStats] = await Promise.all([
            memStore.list({ workspaceId, environmentId: envId, limit: 10 }),
            sqlStore.list({ workspaceId, environmentId: envId, limit: 10 }),
            memStore.queueStats({ workspaceId, environmentId: envId, workerActiveSince }),
            sqlStore.queueStats({ workspaceId, environmentId: envId, workerActiveSince }),
          ]);
          expect(sList, `seed=${seed} ${label} list(${envId})`).toEqual(mList);
          expect(sStats, `seed=${seed} ${label} queueStats(${envId})`).toEqual(mStats);
        }

        const [mWake, sWake] = await Promise.all([
          memStore.listClaimableWakeups({ now: nowIso, reclaimBefore: reclaimBeforeIso, limit: 20 }),
          sqlStore.listClaimableWakeups({ now: nowIso, reclaimBefore: reclaimBeforeIso, limit: 20 }),
        ]);
        expect(sWake, `seed=${seed} ${label} listClaimableWakeups`).toEqual(mWake);
      };

      for (let step = 0; step < 30; step++) {
        clockMs += 500 + nextRand(25_000);
        const nowIso = new Date(clockMs).toISOString();
        const op = nextRand(6);

        if (op === 0 || knownWorks.length === 0) {
          const sessionId = pick(sessionIds);
          const environmentId = envForSession(sessionId);
          const workId = `w_${seed}_${++workSeq}`;
          const ttl = pick([20, 30, 90] as const);
          const input = {
            workspaceId,
            record: {
              ...record,
              work: {
                ...record.work,
                id: workId,
                environmentId,
                data: { type: "session" as const, id: sessionId },
                createdAt: nowIso,
                metadata: {},
              },
              secret: { sessionsToken: `tok_${workId}` },
              claim: null,
              heartbeatTtlSeconds: ttl,
            },
          };
          const [mEnsured, sEnsured] = await Promise.all([
            memStore.ensureSession(input),
            sqlStore.ensureSession(input),
          ]);
          expect(sEnsured, `seed=${seed} step=${step} ensureSession`).toEqual(mEnsured);
          if (!knownWorks.some((w) => w.workId === sEnsured.work.id)) {
            knownWorks.push({ environmentId: sEnsured.work.environmentId, workId: sEnsured.work.id, sessionId });
          }
          await syncCheck(`step=${step}:ensure`);
        } else if (op <= 2) {
          const environmentId = pick(["env_1", "env_2"] as const);
          const workerId = pick(["worker_a", "worker_b"] as const);
          const ttl = pick([20, 45, 90] as const);
          const reclaimBefore = new Date(clockMs - 5_000).toISOString();
          const [mClaim, sClaim] = await Promise.all([
            memStore.claimAvailable({
              workspaceId,
              environmentId,
              claimedAt: nowIso,
              reclaimBefore,
              workerId,
              heartbeatTtlSeconds: ttl,
            }),
            sqlStore.claimAvailable({
              workspaceId,
              environmentId,
              claimedAt: nowIso,
              reclaimBefore,
              workerId,
              heartbeatTtlSeconds: ttl,
            }),
          ]);
          expect(sClaim, `seed=${seed} step=${step} claimAvailable`).toEqual(mClaim);
          await syncCheck(`step=${step}:claim`);
        } else {
          const target = pick(knownWorks);
          const [mCur, sCur] = await Promise.all([
            memStore.find({ workspaceId, environmentId: target.environmentId, workId: target.workId }),
            sqlStore.find({ workspaceId, environmentId: target.environmentId, workId: target.workId }),
          ]);
          expect(sCur).toEqual(mCur);
          if (!sCur || !mCur) continue;

          if (op === 3) {
            const mAck = transitionEnvironmentWorkAcknowledge(toEnvironmentWorkItemRecord(workspaceId, mCur), clockMs);
            const sAck = transitionEnvironmentWorkAcknowledge(toEnvironmentWorkItemRecord(workspaceId, sCur), clockMs);
            expect(sAck).toEqual(mAck);
            if (mAck.ok && sAck.ok) {
              const [mRep, sRep] = await Promise.all([
                memStore.replace({
                  workspaceId,
                  environmentId: target.environmentId,
                  workId: target.workId,
                  expectedRevision: mCur.revision,
                  next: applyEnvironmentWorkItemRecord(mAck.item, mCur),
                }),
                sqlStore.replace({
                  workspaceId,
                  environmentId: target.environmentId,
                  workId: target.workId,
                  expectedRevision: sCur.revision,
                  next: applyEnvironmentWorkItemRecord(sAck.item, sCur),
                }),
              ]);
              expect(sRep, `seed=${seed} step=${step} ack`).toEqual(mRep);
            }
            await syncCheck(`step=${step}:ack`);
          } else if (op === 4) {
            const desiredTtl = pick([20, 45, 90] as const);
            const mHb = transitionEnvironmentWorkHeartbeat(toEnvironmentWorkItemRecord(workspaceId, mCur), {
              nowMs: clockMs,
              desiredTtlSeconds: desiredTtl,
            });
            const sHb = transitionEnvironmentWorkHeartbeat(toEnvironmentWorkItemRecord(workspaceId, sCur), {
              nowMs: clockMs,
              desiredTtlSeconds: desiredTtl,
            });
            expect(sHb).toEqual(mHb);
            if (mHb.ok && sHb.ok) {
              const [mRep, sRep] = await Promise.all([
                memStore.replace({
                  workspaceId,
                  environmentId: target.environmentId,
                  workId: target.workId,
                  expectedRevision: mCur.revision,
                  next: applyEnvironmentWorkItemRecord(mHb.item, mCur),
                }),
                sqlStore.replace({
                  workspaceId,
                  environmentId: target.environmentId,
                  workId: target.workId,
                  expectedRevision: sCur.revision,
                  next: applyEnvironmentWorkItemRecord(sHb.item, sCur),
                }),
              ]);
              expect(sRep, `seed=${seed} step=${step} hb`).toEqual(mRep);
            }
            await syncCheck(`step=${step}:hb`);
          } else {
            const force = nextRand(2) === 0;
            const mStop = transitionEnvironmentWorkStop(toEnvironmentWorkItemRecord(workspaceId, mCur), {
              nowMs: clockMs,
              force,
            });
            const sStop = transitionEnvironmentWorkStop(toEnvironmentWorkItemRecord(workspaceId, sCur), {
              nowMs: clockMs,
              force,
            });
            expect(sStop).toEqual(mStop);
            if (mStop.ok && sStop.ok) {
              const [mRep, sRep] = await Promise.all([
                memStore.replace({
                  workspaceId,
                  environmentId: target.environmentId,
                  workId: target.workId,
                  expectedRevision: mCur.revision,
                  next: applyEnvironmentWorkItemRecord(mStop.item, mCur),
                }),
                sqlStore.replace({
                  workspaceId,
                  environmentId: target.environmentId,
                  workId: target.workId,
                  expectedRevision: sCur.revision,
                  next: applyEnvironmentWorkItemRecord(sStop.item, sCur),
                }),
              ]);
              expect(sRep, `seed=${seed} step=${step} stop`).toEqual(mRep);
            }
            await syncCheck(`step=${step}:stop`);
          }
        }
      }
    }

    // Anti-vacuity: verify shared invariant checker catches corrupted SQL state.
    const sqlNeg = await createBetterSqlite3SqlClient(":memory:");
    await sqlNeg.exec(SCHEMA_SQL);
    const negStore = new SqlEnvironmentWorkStore(sqlNeg, cipher);
    await negStore.insert({ workspaceId: "ws_neg", record });
    await negStore.insert({
      workspaceId: "ws_neg",
      record: { ...record, work: { ...record.work, id: "work_dup" } },
    });
    const r1 = (await negStore.find({ workspaceId: "ws_neg", environmentId: "env_self_01", workId: "work_01" }))!;
    const r2 = (await negStore.find({ workspaceId: "ws_neg", environmentId: "env_self_01", workId: "work_dup" }))!;
    const dupPool = new Map<string, EnvironmentWorkItemRecord>([
      [environmentWorkKey("ws_neg", "env_self_01", r1.work.id), toEnvironmentWorkItemRecord("ws_neg", r1)],
      [environmentWorkKey("ws_neg", "env_self_01", r2.work.id), toEnvironmentWorkItemRecord("ws_neg", r2)],
    ]);
    expect(checkEnvironmentWorkPoolInvariants({ items: dupPool, workerPolls: new Map() }).some((v) => v.id === "INV-S8")).toBe(true);
  });
});

workTokenSqlConformance("environment-work-store-sql (SQLite)", {
  async withSql(fixtureId, run) {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    await sql.exec(`
      ${SCHEMA_SQL}
      CREATE INDEX idx_managed_environment_work_token_hash
        ON managed_environment_work (work_token_hash);
      CREATE TABLE managed_sessions (
        workspace_id text NOT NULL,
        id text NOT NULL,
        document text NOT NULL,
        revision integer NOT NULL,
        agent_id text NOT NULL,
        agent_version integer NOT NULL,
        environment_id text NOT NULL,
        status text NOT NULL,
        created_at integer NOT NULL,
        updated_at integer NOT NULL,
        archived_at integer,
        PRIMARY KEY (workspace_id, id)
      );
    `);
    const workspaceId = `ws_sqlite_${fixtureId}`;
    return run({
      sql,
      workspaceId,
      async seedSession(input) {
        const doc = buildWorkTokenSessionDocument(input);
        const now = Date.now();
        await sql
          .prepare(
            `INSERT INTO managed_sessions (
               workspace_id, id, document, revision, agent_id, agent_version,
               environment_id, status, created_at, updated_at, archived_at
             ) VALUES (?, ?, ?, 1, 'agent_01', 1, ?, 'running', ?, ?, ?)`,
          )
          .bind(
            workspaceId,
            input.sessionId,
            JSON.stringify(doc),
            input.environmentId,
            now,
            now,
            input.archivedAt ?? null,
          )
          .run();
      },
      async updateSessionDocument(input) {
        const doc = buildWorkTokenSessionDocument(input);
        await sql
          .prepare(
            `UPDATE managed_sessions
                SET document = ?, archived_at = ?, updated_at = ?
              WHERE workspace_id = ? AND id = ?`,
          )
          .bind(
            JSON.stringify(doc),
            input.archivedAt ?? null,
            Date.now(),
            workspaceId,
            input.sessionId,
          )
          .run();
      },
    });
  },
});
