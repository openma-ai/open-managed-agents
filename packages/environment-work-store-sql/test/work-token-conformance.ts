// Multi-backend SQL conformance suite for opaque Environment Work handles (#561).
// Runs against SQLite, Cloudflare D1 (workerd), PostgreSQL 16, and MySQL 8.4
// over each backend's real migrated schema to verify AGENTS.md's storage gate:
//   - SHA-256 hash-only storage (no raw token plaintext in sealed_secret or columns)
//   - Indexed token-hash + live managed_sessions JOIN (skills/files/memoryStores/archivedAt)
//   - Mid-session attach/detach + archive reflected live without re-issuing the token
//   - Positive-only LRU cache DB-read count (<= 1 SQL read per token per TTL)
//   - Atomic claim/reclaim & stop hash clearing (no stale generation survives)

import { describe, expect, it } from "vitest";
import type { SqlClient } from "@open-managed-agents/sql-client";
import {
  ENVIRONMENT_WORK_TOKEN_LENGTH,
  environmentWorkTokenSha256Hex,
} from "@open-managed-agents/domain/environment-work";
import { isCurrentEnvironmentWorkClaim } from "@open-managed-agents/environment-work-store";
import {
  authenticateEnvironmentWorkSessionBearer,
  EnvironmentWorkSessionTokenIssuer,
  EnvironmentWorkTokenCache,
} from "../../managed-agents-adapters-runtime/src/environment-work-session-token";
import {
  findEnvironmentWorkByTokenHash,
  SqlEnvironmentWorkStore,
  type EnvironmentWorkSecretCipher,
} from "../src";

export interface WorkTokenSqlConformanceHarness {
  withSql<T>(
    fixtureId: string,
    run: (ctx: {
      sql: SqlClient;
      workspaceId: string;
      seedSession(input: {
        sessionId: string;
        environmentId: string;
        skills?: Array<{ skillId: string; version: string }>;
        files?: Array<{ fileId: string }>;
        memoryStores?: Array<{ memoryStoreId: string; access: "read_only" | "read_write" }>;
        archivedAt?: number | null;
      }): Promise<void>;
      updateSessionDocument(input: {
        sessionId: string;
        environmentId: string;
        skills?: Array<{ skillId: string; version: string }>;
        files?: Array<{ fileId: string }>;
        memoryStores?: Array<{ memoryStoreId: string; access: "read_only" | "read_write" }>;
        archivedAt?: number | null;
      }): Promise<void>;
    }) => Promise<T>,
  ): Promise<T>;
}

const transparentCipher: EnvironmentWorkSecretCipher = {
  seal: async ({ plaintext }) => ({ ciphertext: plaintext }),
  open: async ({ ciphertext }) => ({ plaintext: ciphertext }),
};

export function buildWorkTokenSessionDocument(input: {
  sessionId: string;
  environmentId: string;
  skills?: Array<{ skillId: string; version: string }>;
  files?: Array<{ fileId: string }>;
  memoryStores?: Array<{ memoryStoreId: string; access: "read_only" | "read_write" }>;
  archivedAt?: number | null;
}) {
  return {
    id: input.sessionId,
    environmentId: input.environmentId,
    archivedAt: input.archivedAt === undefined || input.archivedAt === null
      ? null
      : new Date(input.archivedAt).toISOString(),
    agent: {
      id: "agent_01",
      version: 1,
      name: "Agent",
      skills: (input.skills ?? []).map((skill) => ({
        skillId: skill.skillId,
        type: "custom",
        version: skill.version,
      })),
    },
    resources: [
      ...(input.files ?? []).map((file, idx) => ({
        id: `res_file_${idx}`,
        type: "file",
        fileId: file.fileId,
        mountPath: `/mnt/session/uploads/${file.fileId}`,
      })),
      ...(input.memoryStores ?? []).map((store) => ({
        type: "memory_store",
        memoryStoreId: store.memoryStoreId,
        access: store.access,
      })),
    ],
  };
}

function countingSql(inner: SqlClient): { sql: SqlClient; count(): number; reset(): void } {
  let reads = 0;
  return {
    count: () => reads,
    reset: () => { reads = 0; },
    sql: {
      prepare(query: string) {
        const stmt = inner.prepare(query);
        const wrap = (s: typeof stmt): typeof stmt => ({
          bind(...values: unknown[]) {
            return wrap(s.bind(...values));
          },
          first<T = Record<string, unknown>>() {
            reads += 1;
            return s.first<T>();
          },
          all<T = Record<string, unknown>>() {
            reads += 1;
            return s.all<T>();
          },
          run<T = Record<string, unknown>>() {
            return s.run<T>();
          },
        });
        return wrap(stmt);
      },
      batch: inner.batch.bind(inner),
      exec: inner.exec.bind(inner),
    },
  };
}

export function workTokenSqlConformance(
  name: string,
  harness: WorkTokenSqlConformanceHarness,
): void {
  describe(`${name} — opaque Environment Work handle conformance (#561)`, () => {
    it("persists only the SHA-256 hash (no raw token plaintext), enforces constant <=64 char length, and resolves live Session resources", async () => {
      await harness.withSql("live_resources", async ({ sql, workspaceId, seedSession, updateSessionDocument }) => {
        const environmentId = `env_${workspaceId}`;
        const sessionId = `sess_${workspaceId}`;
        const workId = `work_${workspaceId}`;
        const skills = Array.from({ length: 10 }, (_, idx) => ({ skillId: `skill_${idx}`, version: "1" }));
        const files = Array.from({ length: 10 }, (_, idx) => ({ fileId: `file_${idx}` }));
        const memoryStores = [
          { memoryStoreId: "mem_ro", access: "read_only" as const },
          { memoryStoreId: "mem_rw_1", access: "read_write" as const },
          { memoryStoreId: "mem_rw_2", access: "read_write" as const },
        ];
        await seedSession({ sessionId, environmentId, skills, files, memoryStores, archivedAt: null });

        const nowMs = Date.UTC(2026, 10, 10, 12, 0, 0);
        const now = () => new Date(nowMs);
        const issuer = new EnvironmentWorkSessionTokenIssuer({
          now,
          ttlMs: 300_000,
          apiBaseUrl: "https://control.test",
        });
        const issued = await issuer.issue({
          workspaceId,
          environment: { id: environmentId } as never,
          session: { id: sessionId } as never,
          workId,
        });
        if (issued.type !== "issued") throw new Error("expected issued");
        expect(issued.secret.sessionsToken.length).toBe(ENVIRONMENT_WORK_TOKEN_LENGTH);
        expect(issued.secret.sessionsToken.length).toBeLessThanOrEqual(64);

        const store = new SqlEnvironmentWorkStore(sql, transparentCipher);
        const inserted = await store.insert({
          workspaceId,
          record: {
            work: {
              id: workId,
              environmentId,
              data: { type: "session", id: sessionId },
              state: "queued",
              createdAt: now().toISOString(),
              acknowledgedAt: null,
              latestHeartbeatAt: null,
              startedAt: null,
              stopRequestedAt: null,
              stoppedAt: null,
              metadata: {},
            },
            secret: issued.secret,
            claim: null,
            heartbeatTtlSeconds: 90,
          },
        });
        expect(inserted.secret.sessionsToken).toBe(issued.secret.sessionsToken);

        const claimed = await store.claimAvailable({
          workspaceId,
          environmentId,
          workerId: "worker_a",
          claimedAt: now().toISOString(),
          reclaimBefore: new Date(nowMs - 5_000).toISOString(),
          heartbeatTtlSeconds: 90,
        });
        expect(claimed.type).toBe("claimed");
        if (claimed.type !== "claimed") throw new Error("expected claimed");

        const bound = await issuer.bindToClaim({
          secret: claimed.record.secret,
          claimedAt: claimed.record.claim!.claimedAt,
          generation: claimed.record.claim!.generation,
        });
        const activeToken = bound.secret.sessionsToken;
        const activeHash = await environmentWorkTokenSha256Hex(activeToken);
        expect(activeToken.length).toBe(ENVIRONMENT_WORK_TOKEN_LENGTH);
        expect(activeToken.length).toBeLessThanOrEqual(64);

        const replaced = await store.replace({
          workspaceId,
          environmentId,
          workId,
          expectedRevision: claimed.record.revision,
          next: {
            ...claimed.record,
            work: {
              ...claimed.record.work,
              state: "active",
              acknowledgedAt: now().toISOString(),
              startedAt: now().toISOString(),
              latestHeartbeatAt: now().toISOString(),
            },
            secret: bound.secret,
          },
        });
        expect(replaced.type).toBe("replaced");
        if (replaced.type !== "replaced") throw new Error("expected replaced");

        // Verify raw SQL row stores ONLY the SHA-256 hash — zero plaintext token!
        const rawRow = await sql
          .prepare("SELECT sealed_secret, work_token_hash, work_token_expires_at FROM managed_environment_work WHERE workspace_id = ? AND id = ?")
          .bind(workspaceId, workId)
          .first<{ sealed_secret: string; work_token_hash: string | null; work_token_expires_at: number | string | null }>();
        expect(rawRow).not.toBeNull();
        expect(rawRow!.work_token_hash).toBe(activeHash);
        expect(Number(rawRow!.work_token_expires_at)).toBe(Date.parse(bound.secret.tokenExpiresAt!));
        expect(rawRow!.sealed_secret).not.toContain(activeToken);
        expect(rawRow!.sealed_secret).toContain(activeHash);

        // store.find() never returns raw plaintext for opaque tokens
        const loaded = await store.find({ workspaceId, environmentId, workId });
        expect(loaded?.secret.sessionsToken).toBe("");
        expect(loaded?.secret.tokenHash).toBe(activeHash);

        // isCurrentEnvironmentWorkClaim verifies by hash
        expect(await isCurrentEnvironmentWorkClaim({ store, now }, {
          workspaceId,
          environmentId,
          sessionId,
          workId,
          claimedAt: claimed.record.claim!.claimedAt,
          generation: 1,
          token: activeToken,
          method: "GET",
          path: `/v1/sessions/${sessionId}`,
        })).toBe(true);

        // Positive cache proves <= 1 DB read across repeated hot-path calls
        const counted = countingSql(sql);
        const cache = new EnvironmentWorkTokenCache({ ttlMs: 30_000 });
        const resolve = (hash: string) => findEnvironmentWorkByTokenHash(counted.sql, hash);
        for (const path of [
          `/v1/sessions/${sessionId}`,
          `/v1/skills/skill_9/versions/1/content`,
          `/v1/files/file_9/content`,
          `/v1/memory_stores/mem_rw_2/memories`,
          `/v1/sessions/${sessionId}/events`,
        ]) {
          await expect(authenticateEnvironmentWorkSessionBearer({
            token: activeToken,
            method: "GET",
            path,
            resolveByTokenHash: resolve,
            cache,
            now,
          })).resolves.toMatchObject({ workspaceId, sessionId, workId, generation: 1 });
        }
        expect(counted.count()).toBe(1);

        // Mid-session memory store attach: succeeds immediately without re-issuing token!
        await updateSessionDocument({
          sessionId,
          environmentId,
          skills,
          files,
          memoryStores: [...memoryStores, { memoryStoreId: "mem_live_attached", access: "read_write" }],
          archivedAt: null,
        });
        await expect(authenticateEnvironmentWorkSessionBearer({
          token: activeToken,
          method: "POST",
          path: "/v1/memory_stores/mem_live_attached/memories",
          resolveByTokenHash: resolve,
          cache,
          now,
        })).resolves.toMatchObject({ sessionId, workId, generation: 1 });
        expect(counted.count()).toBe(2);

        // Mid-session memory store detach + local invalidation -> rejected immediately
        await updateSessionDocument({
          sessionId,
          environmentId,
          skills,
          files,
          memoryStores,
          archivedAt: null,
        });
        cache.invalidateSession(workspaceId, sessionId);
        await expect(authenticateEnvironmentWorkSessionBearer({
          token: activeToken,
          method: "POST",
          path: "/v1/memory_stores/mem_live_attached/memories",
          resolveByTokenHash: resolve,
          cache,
          now,
        })).resolves.toBeNull();

        // Archiving the Session invalidates the handle
        await updateSessionDocument({
          sessionId,
          environmentId,
          skills,
          files,
          memoryStores,
          archivedAt: nowMs,
        });
        cache.invalidateSession(workspaceId, sessionId);
        await expect(authenticateEnvironmentWorkSessionBearer({
          token: activeToken,
          method: "GET",
          path: `/v1/sessions/${sessionId}`,
          resolveByTokenHash: resolve,
          cache,
          now,
        })).resolves.toBeNull();
      });
    });

    it("clears work_token_hash on reclaim and stop so old generations never remain valid", async () => {
      await harness.withSql("reclaim_and_stop", async ({ sql, workspaceId, seedSession }) => {
        const environmentId = `env_${workspaceId}`;
        const sessionId = `sess_${workspaceId}`;
        const workId = `work_${workspaceId}`;
        await seedSession({ sessionId, environmentId, archivedAt: null });

        let nowMs = Date.UTC(2026, 10, 10, 12, 0, 0);
        const now = () => new Date(nowMs);
        const issuer = new EnvironmentWorkSessionTokenIssuer({ now, ttlMs: 300_000 });
        const issued = await issuer.issue({
          workspaceId,
          environment: { id: environmentId } as never,
          session: { id: sessionId } as never,
          workId,
        });
        if (issued.type !== "issued") throw new Error("expected issued");

        const mutations: Array<{ workId: string; sessionId: string | null }> = [];
        const store = new SqlEnvironmentWorkStore(sql, transparentCipher, {
          onMutate: ({ workId: mutatedWorkId, sessionId: mutatedSessionId }) => {
            mutations.push({ workId: mutatedWorkId, sessionId: mutatedSessionId });
          },
        });
        await store.insert({
          workspaceId,
          record: {
            work: {
              id: workId,
              environmentId,
              data: { type: "session", id: sessionId },
              state: "queued",
              createdAt: now().toISOString(),
              acknowledgedAt: null,
              latestHeartbeatAt: null,
              startedAt: null,
              stopRequestedAt: null,
              stoppedAt: null,
              metadata: {},
            },
            secret: issued.secret,
            claim: null,
            heartbeatTtlSeconds: 60,
          },
        });

        // Generation 1 claim + bind + active
        const c1 = await store.claimAvailable({
          workspaceId,
          environmentId,
          workerId: "w1",
          claimedAt: now().toISOString(),
          reclaimBefore: new Date(nowMs - 5_000).toISOString(),
          heartbeatTtlSeconds: 60,
        });
        if (c1.type !== "claimed") throw new Error("expected c1");
        const b1 = await issuer.bindToClaim({
          secret: c1.record.secret,
          claimedAt: c1.record.claim!.claimedAt,
          generation: 1,
        });
        const r1 = await store.replace({
          workspaceId,
          environmentId,
          workId,
          expectedRevision: c1.record.revision,
          next: { ...c1.record, work: { ...c1.record.work, state: "active" }, secret: b1.secret },
        });
        if (r1.type !== "replaced") throw new Error("expected r1");
        const hash1 = await environmentWorkTokenSha256Hex(b1.secret.sessionsToken);
        expect(await findEnvironmentWorkByTokenHash(sql, hash1)).not.toBeNull();

        // Advance past heartbeat TTL and reclaim -> generation 2 atomically clears hash1!
        nowMs += 65_000;
        const c2 = await store.claimAvailable({
          workspaceId,
          environmentId,
          workerId: "w2",
          claimedAt: now().toISOString(),
          reclaimBefore: new Date(nowMs - 5_000).toISOString(),
          heartbeatTtlSeconds: 60,
        });
        if (c2.type !== "claimed") throw new Error("expected c2");
        expect(c2.record.claim?.generation).toBe(2);
        expect(await findEnvironmentWorkByTokenHash(sql, hash1)).toBeNull();

        const b2 = await issuer.bindToClaim({
          secret: c2.record.secret,
          claimedAt: c2.record.claim!.claimedAt,
          generation: 2,
        });
        const r2 = await store.replace({
          workspaceId,
          environmentId,
          workId,
          expectedRevision: c2.record.revision,
          next: { ...c2.record, work: { ...c2.record.work, state: "active" }, secret: b2.secret },
        });
        if (r2.type !== "replaced") throw new Error("expected r2");
        const hash2 = await environmentWorkTokenSha256Hex(b2.secret.sessionsToken);
        expect(await findEnvironmentWorkByTokenHash(sql, hash1)).toBeNull();
        expect(await findEnvironmentWorkByTokenHash(sql, hash2)).toMatchObject({
          workId,
          claim: { generation: 2, workerId: "w2" },
        });

        // Stop work -> clears hash2 immediately
        const stopped = await store.replace({
          workspaceId,
          environmentId,
          workId,
          expectedRevision: r2.record.revision,
          next: {
            ...r2.record,
            work: { ...r2.record.work, state: "stopped", stoppedAt: now().toISOString() },
            claim: null,
          },
        });
        expect(stopped.type).toBe("replaced");
        expect(await findEnvironmentWorkByTokenHash(sql, hash2)).toBeNull();
        expect(mutations.length).toBeGreaterThanOrEqual(5);
      });
    });
  });
}
