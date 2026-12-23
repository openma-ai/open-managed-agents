import { Context, Effect, Layer } from "effect";
import type {
  ConsoleSessionStream,
  ConsoleSessionStreamAsyncPort,
  Effect as IlvmEffect,
  EffectOutcome,
} from "./generated/console_session_stream_v1.ts";
import { ConsoleSessionStreamPortTag } from "./generated/console_session_stream_v1_effect.ts";

export interface SessionTransportApi {
  readonly execute: (
    effect: IlvmEffect,
    state: ConsoleSessionStream,
    headers: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ) => Effect.Effect<EffectOutcome>;
}

/**
 * Effect-native transport port bridging `console_session_stream.ilvm` effects
 * to real `openma-host` HTTP/SSE endpoints or deterministic in-memory test scripts.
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

/**
 * Adapts a `SessionTransport` + resolved auth headers into the native ILVM
 * `ConsoleSessionStreamPortTag` expected by `generated/console_session_stream_v1_effect.ts`.
 */
export const makeIlvmPortLayer = (
  transport: SessionTransportApi,
  headers: Readonly<Record<string, string>>,
): Layer.Layer<ConsoleSessionStreamPortTag> => {
  const asyncPort: ConsoleSessionStreamAsyncPort = {
    execute: (effect, state, signal) =>
      Effect.runPromise(transport.execute(effect, state, headers, signal)),
  };
  return Layer.succeed(ConsoleSessionStreamPortTag, asyncPort);
};
