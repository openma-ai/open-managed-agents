/**
 * Cloudflare Stateless Planes: Queue Consumer, Cron Scheduled Maintenance & HTTP Triggers.
 *
 * Platform-neutral (`TextEncoder`, zero `node:*`) so it bundles cleanly in `workerd`.
 */

import type { EphemeralDeltaStorePort } from "@open-managed-agents/session-runtime-contract/ephemeral-delta";
import type { EventProjectionStorePort } from "@open-managed-agents/session-runtime-contract/projection";
import type { CompleteHeldToolInput } from "@open-managed-agents/session-runtime-contract/serverless-runtime-host";
import type { SessionWakeupApplication } from "@open-managed-agents/session-wakeup";
import type { CfStatelessRuntimeHost } from "./runtime-host";

export const CF_STATELESS_BRAIN_STEP_PATH = "/__internal/stateless/brain/step";
export const CF_STATELESS_HELD_TOOL_COMPLETE_PATH = "/__internal/stateless/tools/held/complete";
export const CF_STATELESS_WAKEUPS_DRAIN_PATH = "/__internal/stateless/wakeups/drain";

export interface CfStatelessBrainQueueMessage {
  readonly kind?: "stateless_brain";
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly threadId?: string;
  readonly reason?: string;
}

export interface CfQueueMessageLike<T> {
  readonly body: T;
  ack(): void;
  retry(): void;
}

export interface CfQueueBatchLike<T> {
  readonly queue?: string;
  readonly messages: readonly CfQueueMessageLike<T>[];
}

export function isCfStatelessBrainQueueMessage(
  value: unknown,
): value is CfStatelessBrainQueueMessage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === "stateless_brain") return true;
  // Distinguish from legacy DO brain messages which carry required `doNameKind` or `doIdString`.
  return (
    !("doNameKind" in candidate)
    && !("doIdString" in candidate)
    && (candidate.reason === "has_more"
      || candidate.reason === "session_started"
      || candidate.reason === "events_accepted"
      || typeof candidate.sessionId === "string")
  );
}

/** Drain stateless Worker brain steps from a Cloudflare Queue batch. */
export async function handleCfStatelessBrainQueueBatch(
  batch: CfQueueBatchLike<CfStatelessBrainQueueMessage>,
  options: {
    host: Pick<CfStatelessRuntimeHost, "drainOnce">;
    onError?: (error: unknown, message: CfStatelessBrainQueueMessage) => void;
  },
): Promise<{ acked: number; retried: number; claimedTotal: number }> {
  let acked = 0;
  let retried = 0;
  let claimedTotal = 0;
  for (const message of batch.messages) {
    try {
      const result = await options.host.drainOnce();
      claimedTotal += result.claimed;
      if (result.failed && result.failed > 0) {
        options.onError?.(
          new Error(`cf_stateless_brain_step_failed: ${result.failed} step(s) failed`),
          message.body,
        );
        message.retry();
        retried += 1;
        continue;
      }
      message.ack();
      acked += 1;
    } catch (error) {
      options.onError?.(error, message.body);
      message.retry();
      retried += 1;
    }
  }
  return { acked, retried, claimedTotal };
}

export interface HandleCfStatelessScheduledOptions {
  host?: Pick<CfStatelessRuntimeHost, "drainDueWakeups" | "projectionStore" | "ephemeralDeltas">;
  projectionStore?: EventProjectionStorePort;
  ephemeralDeltas?: EphemeralDeltaStorePort;
  wakeupApplication?: SessionWakeupApplication;
  nowMs?: () => number;
  /** Ephemeral delta retention window before GC pruning (default: 120_000 ms). */
  deltaRetentionMs?: number;
}

export interface CfStatelessScheduledResult {
  wakeupsFired: number;
  wakeupsRemaining: number;
  reclaimedClaims: number;
  prunedDeltas: number;
}

/** Run one bounded Cloudflare `scheduled()` maintenance cycle: due wakeups + lease reclaim + delta GC. */
export async function handleCfStatelessScheduled(
  options: HandleCfStatelessScheduledOptions,
): Promise<CfStatelessScheduledResult> {
  const now = (options.nowMs ?? (() => Date.now()))();
  const deltaRetentionMs = Math.max(1_000, options.deltaRetentionMs ?? 120_000);
  const projectionStore = options.projectionStore ?? options.host?.projectionStore;
  const ephemeralDeltas = options.ephemeralDeltas ?? options.host?.ephemeralDeltas;

  const wakeups = options.host
    ? await options.host.drainDueWakeups(undefined, options.wakeupApplication)
    : { fired: 0, remaining: 0 };
  const reclaimedClaims = projectionStore
    ? await projectionStore.reclaimExpiredClaims({ nowMs: now })
    : 0;
  const prunedDeltas = ephemeralDeltas
    ? await ephemeralDeltas.pruneOlderThan({ beforeMs: now - deltaRetentionMs })
    : 0;

  return {
    wakeupsFired: wakeups.fired,
    wakeupsRemaining: wakeups.remaining,
    reclaimedClaims,
    prunedDeltas,
  };
}

function sameBearerSecretWeb(actual: string | null, expected: string): boolean {
  const prefix = "Bearer ";
  if (actual === null || !actual.startsWith(prefix)) return false;
  const encoder = new TextEncoder();
  const actualBytes = encoder.encode(actual.slice(prefix.length));
  const expectedBytes = encoder.encode(expected);
  const maxLen = Math.max(actualBytes.length, expectedBytes.length);
  let diff = actualBytes.length ^ expectedBytes.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (actualBytes[i] ?? 0) ^ (expectedBytes[i] ?? 0);
  }
  return diff === 0;
}

function jsonNoStore(body: unknown, status: number, headers?: Record<string, string>): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      ...headers,
    },
  });
}

export interface CfStatelessHttpHandlerOptions {
  host: Pick<CfStatelessRuntimeHost, "drainOnce" | "completeHeldTool" | "drainDueWakeups">;
  internalSecret?: string;
  wakeupApplication?: SessionWakeupApplication;
}

export interface CfStatelessHttpHandler {
  tryFetch(request: Request): Promise<Response | null>;
  fetch(request: Request): Promise<Response>;
}

/**
 * HTTP internal plane handler for stateless Cloudflare Workers:
 * - `POST /__internal/stateless/brain/step`
 * - `POST /__internal/stateless/tools/held/complete`
 * - `POST /__internal/stateless/wakeups/drain`
 */
export function createCfStatelessHttpHandler(
  options: CfStatelessHttpHandlerOptions,
): CfStatelessHttpHandler {
  async function tryFetch(request: Request): Promise<Response | null> {
    const pathname = new URL(request.url).pathname;
    if (
      pathname !== CF_STATELESS_BRAIN_STEP_PATH
      && pathname !== CF_STATELESS_HELD_TOOL_COMPLETE_PATH
      && pathname !== CF_STATELESS_WAKEUPS_DRAIN_PATH
    ) {
      return null;
    }

    if (request.method !== "POST") {
      return jsonNoStore({ error: "method_not_allowed" }, 405, { allow: "POST" });
    }

    if (!options.internalSecret || !sameBearerSecretWeb(request.headers.get("authorization"), options.internalSecret)) {
      return jsonNoStore({ error: "unauthorized" }, 401);
    }

    if (pathname === CF_STATELESS_BRAIN_STEP_PATH) {
      const result = await options.host.drainOnce();
      return jsonNoStore({ ok: true, ...result }, 200);
    }

    if (pathname === CF_STATELESS_WAKEUPS_DRAIN_PATH) {
      const result = await options.host.drainDueWakeups(undefined, options.wakeupApplication);
      return jsonNoStore({ ok: true, ...result }, 200);
    }

    let body: CompleteHeldToolInput;
    try {
      body = (await request.json()) as CompleteHeldToolInput;
    } catch {
      return jsonNoStore({ error: "invalid_json" }, 400);
    }
    if (!body || typeof body.workspaceId !== "string" || typeof body.sessionId !== "string" || typeof body.toolUseId !== "string") {
      return jsonNoStore({ error: "invalid_held_tool_payload" }, 400);
    }
    const result = await options.host.completeHeldTool(body);
    return jsonNoStore({ ok: true, ...result }, 200);
  }

  return {
    tryFetch,
    async fetch(request: Request): Promise<Response> {
      return (await tryFetch(request)) ?? jsonNoStore({ error: "not_found" }, 404);
    },
  };
}
