import { Context, Effect, Layer } from "effect";
import type {
  ConsoleSessionStream,
  Effect as IlvmEffect,
  EffectOutcome,
} from "./ilvm/console_session_stream_v1.ts";

export interface SessionTransportApi {
  readonly execute: (
    effect: IlvmEffect,
    state: ConsoleSessionStream,
    headers: Readonly<Record<string, string>>,
  ) => Effect.Effect<EffectOutcome>;
}

/**
 * Effect-native transport port bridging `console_session_stream.ilvm` effects
 * to real HTTP/SSE endpoints or deterministic in-memory test scripts.
 */
export class SessionTransport extends Context.Tag("@openma/console-engine/SessionTransport")<
  SessionTransport,
  SessionTransportApi
>() {}

const defaultHappyOutcome = (effect: IlvmEffect): EffectOutcome => {
  switch (effect.kind) {
    case "OpenSseStream":
      return { kind: "OpenSseStreamOk", value: true };
    case "PostUserEvent":
      return { kind: "PostUserEventOk", value: true };
    case "PostToolConfirmation":
      return { kind: "PostToolConfirmationOk", value: true };
    case "SyncWatermarkSnapshot":
      return { kind: "SyncWatermarkSnapshotOk", value: true };
  }
};

export const makeScriptedTransportLayer = (
  scripted: ReadonlyArray<EffectOutcome> = [],
): Layer.Layer<SessionTransport> => {
  let cursor = 0;
  return Layer.succeed(SessionTransport, {
    execute: (effect) =>
      Effect.sync(() => {
        if (cursor < scripted.length) {
          return scripted[cursor++]!;
        }
        return defaultHappyOutcome(effect);
      }),
  });
};
