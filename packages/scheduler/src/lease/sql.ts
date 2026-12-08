// Portable SQL ScheduleLeasePort over `kv_entries`.
//
// Uses only the portable SqlClient SQL subset shared by SQLite, Cloudflare D1,
// PostgreSQL, and MySQL (`"key"` identifier quoting + `ON CONFLICT (...) DO NOTHING`
// translated natively by Mysql2SqlClient). Every acquire gets a unique
// per-attempt token so an unexpired lease (including a cooldown marker) can
// never be prematurely stolen even by the same process/ownerId.

import type { SqlClient } from "@open-managed-agents/sql-client";
import type { ScheduleClock, ScheduleLease, ScheduleLeasePort } from "../ports";

export const DEFAULT_SCHEDULE_LEASE_TENANT = "__oma_scheduler__";
const KEY_PREFIX = "schedule_lease:";

function randomToken(ownerId: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${ownerId}:${hex}`;
}

export interface SqlScheduleLeaseOptions {
  /** Logical tenant namespace inside `kv_entries`. Default `"__oma_scheduler__"`. */
  tenantId?: string;
  clock?: ScheduleClock;
}

export function createSqlScheduleLease(
  sql: SqlClient,
  opts: SqlScheduleLeaseOptions = {},
): ScheduleLeasePort {
  const tenantId = opts.tenantId ?? DEFAULT_SCHEDULE_LEASE_TENANT;
  const clock = opts.clock ?? { now: () => new Date() };

  return {
    async tryAcquire({ key, ownerId, ttlMs }) {
      if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
        throw new RangeError("ScheduleLease ttlMs must be a positive integer");
      }
      const nowMs = clock.now().getTime();
      let expiresAtMs = nowMs + ttlMs;
      const dbKey = `${KEY_PREFIX}${key}`;
      const token = randomToken(ownerId);

      // Step 1: atomically claim an existing expired row if present.
      const updated = await sql
        .prepare(
          `UPDATE kv_entries
              SET value = ?, expires_at = ?
            WHERE tenant_id = ? AND "key" = ? AND (expires_at IS NULL OR expires_at <= ?)`,
        )
        .bind(token, expiresAtMs, tenantId, dbKey, nowMs)
        .run();

      if (updated.meta.changes !== 1) {
        // Step 2: atomically insert when no row existed yet.
        const inserted = await sql
          .prepare(
            `INSERT INTO kv_entries (tenant_id, "key", value, expires_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (tenant_id, "key") DO NOTHING`,
          )
          .bind(tenantId, dbKey, token, expiresAtMs)
          .run();
        if (inserted.meta.changes !== 1) {
          return null;
        }
      }

      return {
        key,
        ownerId,
        get expiresAtMs() {
          return expiresAtMs;
        },
        async release() {
          await sql
            .prepare(
              `DELETE FROM kv_entries
                WHERE tenant_id = ? AND "key" = ? AND value = ?`,
            )
            .bind(tenantId, dbKey, token)
            .run();
        },
        async renew(nextTtlMs) {
          if (!Number.isSafeInteger(nextTtlMs) || nextTtlMs <= 0) {
            throw new RangeError("ScheduleLease renew ttlMs must be a positive integer");
          }
          const currentNow = clock.now().getTime();
          const nextExpires = currentNow + nextTtlMs;
          const res = await sql
            .prepare(
              `UPDATE kv_entries
                  SET expires_at = ?
                WHERE tenant_id = ? AND "key" = ? AND value = ? AND expires_at > ?`,
            )
            .bind(nextExpires, tenantId, dbKey, token, currentNow)
            .run();
          if (res.meta.changes === 1) {
            expiresAtMs = nextExpires;
            return true;
          }
          return false;
        },
      } satisfies ScheduleLease;
    },
  };
}
