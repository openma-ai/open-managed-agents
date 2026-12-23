import { Data, Effect, Stream, SubscriptionRef } from "effect";
import {
  initialMachine,
  type ConsoleSessionStream,
  type Input,
  type Machine,
} from "./generated/console_session_stream_v1.ts";
import {
  IlvmStepError,
  driveEffect,
} from "./generated/console_session_stream_v1_effect.ts";
import { AuthPlugin, type AuthPluginError } from "./plugins/auth.ts";
import { SessionTransport, makeIlvmPortLayer } from "./transport.ts";

export class EngineTransitionError extends Data.TaggedError("EngineTransitionError")<{
  readonly code: string;
  readonly message: string;
}> {}

export interface WatermarkVector {
  readonly [threadId: string]: number;
}

export interface ConsoleEngineSnapshot {
  readonly sessionId: string;
  readonly machine: Machine;
  readonly watermarks: WatermarkVector;
}

export interface SessionStreamEngineHandle {
  readonly snapshotRef: SubscriptionRef.SubscriptionRef<ConsoleEngineSnapshot>;
  readonly changes: Stream.Stream<ConsoleEngineSnapshot>;
  readonly authenticateFromPlugin: Effect.Effect<
    ConsoleEngineSnapshot,
    AuthPluginError | EngineTransitionError | IlvmStepError
  >;
  readonly expireAuth: Effect.Effect<ConsoleEngineSnapshot, EngineTransitionError | IlvmStepError>;
  readonly connect: Effect.Effect<
    ConsoleEngineSnapshot,
    AuthPluginError | EngineTransitionError | IlvmStepError
  >;
  readonly receiveThreadEvent: (
    threadId: string,
    threadSeq: number,
  ) => Effect.Effect<ConsoleEngineSnapshot, EngineTransitionError | IlvmStepError>;
  readonly dropStream: Effect.Effect<ConsoleEngineSnapshot, EngineTransitionError | IlvmStepError>;
  readonly submitMessage: Effect.Effect<
    ConsoleEngineSnapshot,
    AuthPluginError | EngineTransitionError | IlvmStepError
  >;
  readonly reconcileAmbiguousSubmit: Effect.Effect<
    ConsoleEngineSnapshot,
    AuthPluginError | EngineTransitionError | IlvmStepError
  >;
  readonly requestApproval: Effect.Effect<
    ConsoleEngineSnapshot,
    EngineTransitionError | IlvmStepError
  >;
  readonly submitApproval: Effect.Effect<
    ConsoleEngineSnapshot,
    AuthPluginError | EngineTransitionError | IlvmStepError
  >;
  readonly close: Effect.Effect<ConsoleEngineSnapshot, EngineTransitionError | IlvmStepError>;
}

/**
 * Creates a headless Effect-TS + ILVM session stream engine backed directly by
 * ILVM's native `--adapter effect` (`driveEffect` + `ConsoleSessionStreamPortTag`).
 */
export const makeSessionStreamEngine = (
  sessionId: string,
): Effect.Effect<SessionStreamEngineHandle, never, AuthPlugin | SessionTransport> =>
  Effect.gen(function* () {
    const auth = yield* AuthPlugin;
    const transport = yield* SessionTransport;

    const snapshotRef = yield* SubscriptionRef.make<ConsoleEngineSnapshot>({
      sessionId,
      machine: initialMachine(),
      watermarks: {},
    });

    const stepViaGeneratedEffect = (
      input: Input,
      headers: Readonly<Record<string, string>>,
    ): Effect.Effect<ConsoleEngineSnapshot, IlvmStepError> =>
      Effect.gen(function* () {
        const snap = yield* SubscriptionRef.get(snapshotRef);
        const portLayer = makeIlvmPortLayer(transport, headers);
        const res = yield* driveEffect(snap.machine, input, 16, "FailFast").pipe(
          Effect.provide(portLayer),
        );
        const next: ConsoleEngineSnapshot = { ...snap, machine: res.machine };
        yield* SubscriptionRef.set(snapshotRef, next);
        return next;
      });

    const withAuthHeaders = (
      input: Input,
    ): Effect.Effect<ConsoleEngineSnapshot, AuthPluginError | IlvmStepError> =>
      Effect.gen(function* () {
        const headers = yield* auth.getHeaders;
        return yield* stepViaGeneratedEffect(input, headers);
      });

    return {
      snapshotRef,
      changes: snapshotRef.changes,
      authenticateFromPlugin: withAuthHeaders({ kind: "StartAuthenticate" }),
      expireAuth: stepViaGeneratedEffect({ kind: "StartExpireAuth" }, {}),
      connect: withAuthHeaders({ kind: "StartConnect" }),
      receiveThreadEvent: (threadId, threadSeq) =>
        Effect.gen(function* () {
          const cur = yield* SubscriptionRef.get(snapshotRef);
          const prev = cur.watermarks[threadId] ?? 0;
          if (threadSeq < prev) {
            return yield* Effect.fail(
              new EngineTransitionError({
                code: "WATERMARK_REGRESSION",
                message: `thread ${threadId} seq ${threadSeq} < ${prev}`,
              }),
            );
          }
          const next = yield* stepViaGeneratedEffect({ kind: "StartReceiveEvent" }, {});
          const updated: ConsoleEngineSnapshot = {
            ...next,
            watermarks: { ...next.watermarks, [threadId]: threadSeq },
          };
          yield* SubscriptionRef.set(snapshotRef, updated);
          return updated;
        }),
      dropStream: stepViaGeneratedEffect({ kind: "StartDropStream" }, {}),
      submitMessage: withAuthHeaders({ kind: "StartSubmitMessage" }),
      reconcileAmbiguousSubmit: withAuthHeaders({ kind: "StartReconcileAmbiguousSubmit" }),
      requestApproval: stepViaGeneratedEffect({ kind: "StartRequestApproval" }, {}),
      submitApproval: withAuthHeaders({ kind: "StartSubmitApproval" }),
      close: stepViaGeneratedEffect({ kind: "StartClose" }, {}),
    };
  });

export type { ConsoleSessionStream };
