// In-memory ScheduleLeasePort for single-instance processes and deterministic tests.

import type { ScheduleClock, ScheduleLease, ScheduleLeasePort } from "../ports";

interface LeaseRecord {
  token: string;
  ownerId: string;
  expiresAtMs: number;
}

function randomToken(ownerId: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${ownerId}:${hex}`;
}

export function createMemoryScheduleLease(opts?: { clock?: ScheduleClock }): ScheduleLeasePort {
  const clock = opts?.clock ?? { now: () => new Date() };
  const leases = new Map<string, LeaseRecord>();

  return {
    async tryAcquire({ key, ownerId, ttlMs }) {
      if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
        throw new RangeError("ScheduleLease ttlMs must be a positive integer");
      }
      const nowMs = clock.now().getTime();
      const existing = leases.get(key);
      if (existing !== undefined && existing.expiresAtMs > nowMs) {
        return null;
      }
      const token = randomToken(ownerId);
      const record: LeaseRecord = {
        token,
        ownerId,
        expiresAtMs: nowMs + ttlMs,
      };
      leases.set(key, record);

      return {
        key,
        ownerId,
        get expiresAtMs() {
          return record.expiresAtMs;
        },
        async release() {
          const current = leases.get(key);
          if (current?.token === token) leases.delete(key);
        },
        async renew(nextTtlMs) {
          if (!Number.isSafeInteger(nextTtlMs) || nextTtlMs <= 0) {
            throw new RangeError("ScheduleLease renew ttlMs must be a positive integer");
          }
          const current = leases.get(key);
          const currentNow = clock.now().getTime();
          if (current?.token !== token || current.expiresAtMs <= currentNow) return false;
          current.expiresAtMs = currentNow + nextTtlMs;
          return true;
        },
      } satisfies ScheduleLease;
    },
  };
}
