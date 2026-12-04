/**
 * Stateless Cloudflare Queue Consumer Worker for Brain & Tool Execution (ADR 0019).
 *
 * Why a Cloudflare Queue Consumer Worker?
 * - Up to 15-minute wall-clock execution budget (vs 30s on HTTP `ctx.waitUntil`)
 * - Up to 5-minute CPU budget (`limits.cpu_ms: 300000`)
 * - **$0 wall-clock duration billing** while waiting on LLM streaming, E2B/Daytona
 *   sandboxes, or upstream HTTP/MCP calls (whereas holding a Durable Object awake
 *   burns $12.50/M GB-s at fixed 128 MB).
 *
 * Architecture:
 * - `SessionDO` stays a 0-hold Control Plane DO (~2-5ms SQLite commits + Hibernatable WS).
 * - When a thread becomes ready or tool requests are queued, `SessionDO` sends a
 *   `CfSessionWorkQueueMessage` to `SESSION_WORK_QUEUE` and returns immediately.
 * - This stateless consumer deduplicates at-least-once deliveries per batch, runs
 *   the step / tool drain outside `SessionDO`, and pushes coalesced transient delta
 *   batches (150ms window via `CoalescingFanoutBuffer`) + committed results back to
 *   `SessionDO` via short internal RPCs.
 */

import { Effect, Layer } from "effect";
import type { CfSessionWorkQueueMessage, Env } from "@open-managed-agents/shared";
import {
  EphemeralFanoutPort,
  FanoutError,
  makeCoalescingFanoutHandle,
  runKernelEffect,
  type CoalescingFanoutHandle,
  type TransientDeltaFrame,
} from "@open-managed-agents/session-runtime-contract/runtime-kernel";
import {
  CF_DO_QUEUE_STEP_PATH,
  CF_DO_QUEUE_TOOL_DRAIN_PATH,
  CF_DO_TRANSIENT_DELTAS_PATH,
} from "./session-do-control-plane";

export interface SessionDoStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface CfWorkQueueConsumerOptions {
  /** Coalescing window for transient token/thinking/tool-input RPC batches to SessionDO (default: 150ms). */
  readonly fanoutFlushIntervalMs?: number;
  /** Resolve a SessionDO stub for `(workspaceId, sessionId)`. Defaults to `env.SESSION_DO`. */
  readonly resolveSessionDo?: (
    env: Env,
    scope: { workspaceId: string; sessionId: string },
  ) => SessionDoStubLike;
  /**
   * Optional stateless Brain step runner that executes the LLM step directly in
   * the Queue Consumer Worker and emits coalesced transient deltas via `fanout`.
   * When omitted, dispatches to `SessionDO` via `POST /__internal/queue-step`.
   */
  readonly runStatelessBrainStep?: (input: {
    readonly env: Env;
    readonly message: Extract<CfSessionWorkQueueMessage, { kind: "session_step" }>;
    readonly doStub: SessionDoStubLike;
    readonly fanout: CoalescingFanoutHandle;
  }) => Promise<void>;
  /**
   * Optional stateless Tool drain runner that executes queued `managed_tool_requests`
   * directly in the Queue Consumer Worker and posts `user.tool_result` back to `SessionDO`.
   * When omitted, dispatches to `SessionDO` via `POST /__internal/queue-tool-drain`.
   */
  readonly runStatelessToolDrain?: (input: {
    readonly env: Env;
    readonly message: Extract<CfSessionWorkQueueMessage, { kind: "tool_drain" }>;
    readonly doStub: SessionDoStubLike;
  }) => Promise<void>;
  readonly onError?: (error: unknown, message: CfSessionWorkQueueMessage) => void;
}

export function defaultResolveSessionDo(
  env: Env,
  scope: { workspaceId: string; sessionId: string },
): SessionDoStubLike {
  if (!env.SESSION_DO) {
    throw new Error("SESSION_DO binding is required for session work queue dispatch");
  }
  const key = scope.workspaceId
    ? JSON.stringify([scope.workspaceId, scope.sessionId])
    : scope.sessionId;
  return env.SESSION_DO.get(env.SESSION_DO.idFromName(key));
}

/**
 * Effect `Layer<EphemeralFanoutPort>` that pushes coalesced transient delta batches
 * to `SessionDO` via a short ~2ms `POST /__internal/transient-deltas` RPC.
 */
export function makeCfDoEphemeralFanoutLayer(
  doStub: SessionDoStubLike,
  options: { readonly workspaceId: string; readonly sessionId: string },
): Layer.Layer<EphemeralFanoutPort> {
  return Layer.succeed(EphemeralFanoutPort, {
    publishBatch: ({ frames }) =>
      Effect.tryPromise({
        try: async () => {
          const response = await doStub.fetch(
            `http://internal${CF_DO_TRANSIENT_DELTAS_PATH}`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-oma-workspace-id": options.workspaceId,
              },
              body: JSON.stringify({ frames }),
            },
          );
          if (!response.ok) {
            throw new Error(
              `SessionDO transient delta fanout failed with HTTP ${response.status}`,
            );
          }
        },
        catch: (cause) =>
          new FanoutError({
            workspaceId: options.workspaceId,
            sessionId: options.sessionId,
            cause,
          }),
      }),
  });
}

export interface CfWorkQueueBatchSummary {
  readonly received: number;
  readonly deduplicated: number;
  readonly succeeded: number;
  readonly retried: number;
}

/**
 * Deduplicate at-least-once Cloudflare Queue deliveries within a batch while
 * preserving the first occurrence order. Duplicate messages are immediately acked.
 */
export function deduplicateQueueMessages<T extends CfSessionWorkQueueMessage>(
  messages: readonly Message<T>[],
): {
  readonly unique: Message<T>[];
  readonly duplicates: Message<T>[];
} {
  const seen = new Set<string>();
  const unique: Message<T>[] = [];
  const duplicates: Message<T>[] = [];
  for (const msg of messages) {
    const key = msg.body?.dedupeKey ?? `${msg.body?.kind}:${msg.body?.workspaceId}:${msg.body?.sessionId}`;
    if (seen.has(key)) {
      duplicates.push(msg);
    } else {
      seen.add(key);
      unique.push(msg);
    }
  }
  return { unique, duplicates };
}

/**
 * Create a reusable stateless Cloudflare Queue Consumer handler for `SESSION_WORK_QUEUE`.
 */
export function createCfSessionWorkQueueConsumer(
  options: CfWorkQueueConsumerOptions = {},
) {
  const resolveDo = options.resolveSessionDo ?? defaultResolveSessionDo;
  const fanoutFlushIntervalMs = options.fanoutFlushIntervalMs ?? 150;

  async function processOneMessage(
    env: Env,
    body: CfSessionWorkQueueMessage,
  ): Promise<void> {
    const doStub = resolveDo(env, {
      workspaceId: body.workspaceId,
      sessionId: body.sessionId,
    });

    if (body.kind === "tool_drain") {
      if (options.runStatelessToolDrain) {
        await options.runStatelessToolDrain({ env, message: body, doStub });
        return;
      }
      const res = await doStub.fetch(
        `http://internal${CF_DO_QUEUE_TOOL_DRAIN_PATH}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-oma-workspace-id": body.workspaceId,
          },
          body: JSON.stringify({
            workspaceId: body.workspaceId,
            sessionId: body.sessionId,
            triggeredAtMs: body.triggeredAtMs,
          }),
        },
      );
      if (!res.ok) {
        throw new Error(`SessionDO queue-tool-drain failed with HTTP ${res.status}`);
      }
      return;
    }

    // kind === "session_step"
    if (options.runStatelessBrainStep) {
      const fanoutLayer = makeCfDoEphemeralFanoutLayer(doStub, {
        workspaceId: body.workspaceId,
        sessionId: body.sessionId,
      });
      await runKernelEffect(
        Effect.scoped(
          Effect.gen(function* () {
            const fanout = yield* makeCoalescingFanoutHandle({
              workspaceId: body.workspaceId,
              sessionId: body.sessionId,
              flushIntervalMs: fanoutFlushIntervalMs,
              onFanoutError: (err) => options.onError?.(err, body),
            });
            yield* Effect.tryPromise({
              try: () =>
                options.runStatelessBrainStep!({
                  env,
                  message: body,
                  doStub,
                  fanout,
                }),
              catch: (err) => err,
            });
            yield* fanout.flush;
          }),
        ).pipe(Effect.provide(fanoutLayer)),
      );
      return;
    }

    const res = await doStub.fetch(
      `http://internal${CF_DO_QUEUE_STEP_PATH}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-oma-workspace-id": body.workspaceId,
        },
        body: JSON.stringify({
          workspaceId: body.workspaceId,
          sessionId: body.sessionId,
          threadId: body.threadId,
          readyKind: body.readyKind,
          triggeredAtMs: body.triggeredAtMs,
        }),
      },
    );
    if (!res.ok) {
      throw new Error(`SessionDO queue-step failed with HTTP ${res.status}`);
    }
  }

  return {
    async handleBatch(
      batch: Pick<MessageBatch<CfSessionWorkQueueMessage>, "messages">,
      env: Env,
    ): Promise<CfWorkQueueBatchSummary> {
      const { unique, duplicates } = deduplicateQueueMessages(batch.messages);
      for (const dup of duplicates) {
        dup.ack();
      }

      let succeeded = 0;
      let retried = 0;
      await Promise.all(
        unique.map(async (msg) => {
          try {
            await processOneMessage(env, msg.body);
            msg.ack();
            succeeded += 1;
          } catch (error) {
            options.onError?.(error, msg.body);
            msg.retry();
            retried += 1;
          }
        }),
      );

      return {
        received: batch.messages.length,
        deduplicated: duplicates.length,
        succeeded,
        retried,
      };
    },
  };
}

const defaultConsumer = createCfSessionWorkQueueConsumer({
  onError: (error, message) => {
    console.error("[cf-work-queue] message failed", {
      kind: message.kind,
      sessionId: message.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  },
});

export function handleSessionWorkQueueBatch(
  batch: MessageBatch<CfSessionWorkQueueMessage>,
  env: Env,
): Promise<CfWorkQueueBatchSummary> {
  return defaultConsumer.handleBatch(batch, env);
}

export type { TransientDeltaFrame };
