/**
 * ADR 0018 Vercel Serverless Projection Drainer & Held-Tool Resume Primitive.
 *
 * Vercel Functions are short-lived HTTP invocations with no background daemon loop.
 * This module wraps `NodeProjectionSlotRunner` (`SessionSlotRunner.drainOnce()`) so:
 * 1. Bounded poll / webhook invocations execute one slot-bounded step per ready thread
 *    and exit cleanly before the function deadline.
 * 2. Long-running tools parked via `agent.tool_held` (`external_handle`) release the
 *    serverless slot immediately and resume deterministically when an external callback
 *    completes the held tool via `completeHeldTool(...)`.
 */

import {
  NodeProjectionSlotRunner,
  type NodeProjectionSlotRunnerOptions,
} from "@open-managed-agents/main-node/control-plane";

export type VercelProjectionStore = NodeProjectionSlotRunnerOptions["projectionStore"];

export interface CompleteHeldToolInput {
  workspaceId: string;
  sessionId: string;
  threadId?: string;
  toolUseId: string;
  externalHandle?: string;
  content: unknown;
  isError?: boolean;
  /** Optional explicit sequence number when caller has already committed to Event Log. */
  nextSeq?: number;
  processedAtMs?: number;
}

export type CompleteHeldToolResult =
  | { status: "resumed"; resumed: true; appliedSeq: number }
  | { status: "already_closed"; resumed: false }
  | { status: "not_held"; resumed: false }
  | { status: "handle_mismatch"; resumed: false };

export interface VercelProjectionDrainer {
  drainOnce(signal?: AbortSignal): Promise<{ claimed: number; hasMoreHint: boolean }>;
  completeHeldTool(input: CompleteHeldToolInput): Promise<CompleteHeldToolResult>;
}

export interface CreateVercelProjectionDrainerOptions {
  ownerId: string;
  /** Bounded per-invocation slot cap (defaults to 1 for serverless functions). */
  maxSlots?: number;
  /** Short lease TTL aligned with serverless invocation budget (default 25_000ms). */
  leaseTtlMs?: number;
  projectionStore: VercelProjectionStore;
  readyKinds?: NodeProjectionSlotRunnerOptions["readyKinds"];
  nowMs?: () => number;
  /**
   * Commit a canonical `agent.tool_result` to the authoritative Event Log before folding
   * it into the projection store. Must return the assigned monotonic `event_seq`.
   */
  appendHeldToolResult?: (input: {
    workspaceId: string;
    sessionId: string;
    threadId: string;
    toolUseId: string;
    externalHandle?: string;
    content: unknown;
    isError?: boolean;
    processedAtMs: number;
  }) => Promise<{ seq: number }>;
  executeStep: NodeProjectionSlotRunnerOptions["executeStep"];
  onError?: NodeProjectionSlotRunnerOptions["onError"];
}

export function createVercelProjectionDrainer(
  options: CreateVercelProjectionDrainerOptions,
): VercelProjectionDrainer {
  const nowMs = options.nowMs ?? (() => Date.now());
  let activeRequestSignal: AbortSignal | undefined;

  const slotRunner = new NodeProjectionSlotRunner({
    ownerId: options.ownerId,
    maxSlots: options.maxSlots ?? 1,
    leaseTtlMs: options.leaseTtlMs ?? 25_000,
    projectionStore: options.projectionStore,
    readyKinds: options.readyKinds,
    nowMs,
    executeStep: async (projection, ctx) => {
      const requestSignal = activeRequestSignal;
      if (!requestSignal) {
        return options.executeStep(projection, ctx);
      }
      const combined = AbortSignal.any([ctx.signal, requestSignal]);
      return options.executeStep(projection, { fence: ctx.fence, signal: combined });
    },
    onError: options.onError,
  });

  return {
    async drainOnce(signal?: AbortSignal) {
      signal?.throwIfAborted();
      activeRequestSignal = signal;
      try {
        return await slotRunner.drainOnce();
      } finally {
        activeRequestSignal = undefined;
      }
    },

    async completeHeldTool(input: CompleteHeldToolInput): Promise<CompleteHeldToolResult> {
      const threadId = input.threadId && input.threadId.length > 0 ? input.threadId : "sthr_primary";
      const scope = {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        threadId,
      };
      const current = await options.projectionStore.load(scope);
      const openCall = current?.openCalls.get(input.toolUseId);
      if (!current || !openCall) {
        return { status: "already_closed", resumed: false };
      }
      if (openCall.state !== "held") {
        return { status: "not_held", resumed: false };
      }
      if (
        input.externalHandle !== undefined
        && openCall.externalHandle !== undefined
        && openCall.externalHandle !== input.externalHandle
      ) {
        return { status: "handle_mismatch", resumed: false };
      }

      const processedAtMs = input.processedAtMs ?? nowMs();
      let seq = input.nextSeq;
      if (options.appendHeldToolResult) {
        const appended = await options.appendHeldToolResult({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          threadId,
          toolUseId: input.toolUseId,
          ...(input.externalHandle !== undefined ? { externalHandle: input.externalHandle } : {}),
          content: input.content,
          ...(input.isError !== undefined ? { isError: input.isError } : {}),
          processedAtMs,
        });
        seq = appended.seq;
      }
      if (seq === undefined) {
        seq = current.thread.appliedSeq + 1;
      }

      const nextState = await options.projectionStore.applyEvents(scope, [
        {
          seq,
          type: "agent.tool_result",
          tool_use_id: input.toolUseId,
          session_thread_id: threadId,
          processedAtMs,
        },
      ]);
      return {
        status: "resumed",
        resumed: true,
        appliedSeq: nextState.thread.appliedSeq,
      };
    },
  };
}
