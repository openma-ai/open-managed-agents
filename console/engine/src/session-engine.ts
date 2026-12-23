import { Data, Effect, Stream, SubscriptionRef } from "effect";
import {
  initialMachine,
  observe,
  type ConsoleSessionStream,
  type Input,
  type Machine,
} from "./ilvm/console_session_stream_v1.ts";
import { AuthPlugin, type AuthPluginError } from "./plugins/auth.ts";
import { SessionTransport } from "./transport.ts";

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
    AuthPluginError | EngineTransitionError
  >;
  readonly expireAuth: Effect.Effect<ConsoleEngineSnapshot, EngineTransitionError>;
  readonly connect: Effect.Effect<
    ConsoleEngineSnapshot,
    AuthPluginError | EngineTransitionError
  >;
  readonly receiveThreadEvent: (
    threadId: string,
    threadSeq: number,
  ) => Effect.Effect<ConsoleEngineSnapshot, EngineTransitionError>;
  readonly dropStream: Effect.Effect<ConsoleEngineSnapshot, EngineTransitionError>;
  readonly submitMessage: Effect.Effect<
    ConsoleEngineSnapshot,
    AuthPluginError | EngineTransitionError
  >;
  readonly reconcileAmbiguousSubmit: Effect.Effect<
    ConsoleEngineSnapshot,
    AuthPluginError | EngineTransitionError
  >;
  readonly requestApproval: Effect.Effect<ConsoleEngineSnapshot, EngineTransitionError>;
  readonly submitApproval: Effect.Effect<
    ConsoleEngineSnapshot,
    AuthPluginError | EngineTransitionError
  >;
  readonly close: Effect.Effect<ConsoleEngineSnapshot, EngineTransitionError>;
}

/**
 * Creates a headless Effect-TS + ILVM session stream engine.
 * Every transition is checked online via ILVM `observe(..., "FailFast")`.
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

    const stepAndDrive = (
      input: Input,
      headers: Readonly<Record<string, string>>,
    ): Effect.Effect<ConsoleEngineSnapshot, EngineTransitionError> =>
      Effect.gen(function* () {
        let snap = yield* SubscriptionRef.get(snapshotRef);
        const first = observe(snap.machine, input, "FailFast");
        if (!first.ok) {
          return yield* Effect.fail(
            new EngineTransitionError({ code: first.code, message: first.message }),
          );
        }
        snap = { ...snap, machine: first.machine };
        yield* SubscriptionRef.set(snapshotRef, snap);

        let effects = first.effects;
        let guard = 0;
        while (effects.length > 0 && snap.machine.activeFrame !== null) {
          if (++guard > 16) {
            return yield* Effect.fail(
              new EngineTransitionError({
                code: "MAX_STEPS",
                message: "effect loop exceeded safety bound",
              }),
            );
          }
          const outcome = yield* transport.execute(effects[0]!, snap.machine.state, headers);
          const resumed = observe(snap.machine, { kind: "Resume", outcome }, "FailFast");
          if (!resumed.ok) {
            return yield* Effect.fail(
              new EngineTransitionError({ code: resumed.code, message: resumed.message }),
            );
          }
          snap = { ...snap, machine: resumed.machine };
          yield* SubscriptionRef.set(snapshotRef, snap);
          effects = resumed.effects;
        }
        return snap;
      });

    const withAuthHeaders = (
      input: Input,
    ): Effect.Effect<ConsoleEngineSnapshot, AuthPluginError | EngineTransitionError> =>
      Effect.gen(function* () {
        const headers = yield* auth.getHeaders;
        return yield* stepAndDrive(input, headers);
      });

    return {
      snapshotRef,
      changes: snapshotRef.changes,
      authenticateFromPlugin: withAuthHeaders({ kind: "StartAuthenticate" }),
      expireAuth: stepAndDrive({ kind: "StartExpireAuth" }, {}),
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
          const next = yield* stepAndDrive({ kind: "StartReceiveEvent" }, {});
          const updated: ConsoleEngineSnapshot = {
            ...next,
            watermarks: { ...next.watermarks, [threadId]: threadSeq },
          };
          yield* SubscriptionRef.set(snapshotRef, updated);
          return updated;
        }),
      dropStream: stepAndDrive({ kind: "StartDropStream" }, {}),
      submitMessage: withAuthHeaders({ kind: "StartSubmitMessage" }),
      reconcileAmbiguousSubmit: withAuthHeaders({ kind: "StartReconcileAmbiguousSubmit" }),
      requestApproval: stepAndDrive({ kind: "StartRequestApproval" }, {}),
      submitApproval: withAuthHeaders({ kind: "StartSubmitApproval" }),
      close: stepAndDrive({ kind: "StartClose" }, {}),
    };
  });

export type { ConsoleSessionStream };
