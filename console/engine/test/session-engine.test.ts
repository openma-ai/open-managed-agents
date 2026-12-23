import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  AuthPlugin,
  BondPluginRegistry,
  CodeModeBondPluginDescriptor,
  EnvironmentBondPluginDescriptor,
  McpBondPluginDescriptor,
  OpenMatterBondPluginDescriptor,
  ServerToolBondPluginDescriptor,
  checkInvariants,
  initialState,
  makeApiKeyAuthPluginLayer,
  makeBondPluginRegistryLayer,
  makeOidcCookieAuthPluginLayer,
  makeScriptedTransportLayer,
  makeSessionStreamEngine,
} from "../src/index.ts";

describe("Console v2 Engine (ILVM + Effect-TS + Auth/Bond Plugins)", () => {
  it("gates stream & mutations behind AuthPlugin and tracks monotonic per-thread watermarks", async () => {
    const layer = Layer.mergeAll(
      makeApiKeyAuthPluginLayer({ apiKey: "oma_test_key", workspaceId: "ws_demo" }),
      makeScriptedTransportLayer(),
    );

    const finalSnap = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* makeSessionStreamEngine("sess_1");

        // Must authenticate before connecting (ILVM precondition enforcement)
        const unauthConnect = yield* Effect.either(engine.connect);
        expect(unauthConnect._tag).toBe("Left");

        yield* engine.authenticateFromPlugin;
        const live = yield* engine.connect;
        expect(live.machine.state.stream).toBe("Live");
        expect(live.machine.state.reconnect_epoch).toBe(1);

        yield* engine.receiveThreadEvent("main", 1);
        const afterSub = yield* engine.receiveThreadEvent("sub_1", 4);
        expect(afterSub.watermarks).toEqual({ main: 1, sub_1: 4 });

        // Regression on per-thread watermark MUST fail
        const regressed = yield* Effect.either(engine.receiveThreadEvent("sub_1", 2));
        expect(regressed._tag).toBe("Left");

        return yield* engine.close;
      }).pipe(Effect.provide(layer)),
    );

    expect(finalSnap.machine.state.stream).toBe("Closed");
    expect(finalSnap.machine.state.closed_rank).toBe(1);
  });

  it("enforces fail-closed UnknownOutcome on Ambiguous submit until server snapshot reconciles", async () => {
    const layer = Layer.mergeAll(
      makeApiKeyAuthPluginLayer({ apiKey: "oma_test_key" }),
      makeScriptedTransportLayer([
        { kind: "OpenSseStreamOk", value: true },
        { kind: "Ambiguous" },
        { kind: "SyncWatermarkSnapshotOk", value: true },
      ]),
    );

    const reconciled = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* makeSessionStreamEngine("sess_2");
        yield* engine.authenticateFromPlugin;
        yield* engine.connect;
        yield* engine.requestApproval;

        const amb = yield* engine.submitMessage;
        expect(amb.machine.state.submit).toBe("UnknownOutcome");

        // Blind resubmit and approval submission are both blocked while UnknownOutcome is unreconciled
        const blindResubmit = yield* Effect.either(engine.submitMessage);
        expect(blindResubmit._tag).toBe("Left");
        const blockedApproval = yield* Effect.either(engine.submitApproval);
        expect(blockedApproval._tag).toBe("Left");

        // Reconciling against server watermark snapshot unlocks state cleanly
        return yield* engine.reconcileAmbiguousSubmit;
      }).pipe(Effect.provide(layer)),
    );

    expect(reconciled.machine.state.submit).toBe("Idle");
    expect(reconciled.machine.state.watermark_seq).toBe(1);
  });

  it("anti-vacuity: rejects unauthenticated Live stream invariant violation", () => {
    const broken = { ...initialState(), auth: "Unauthenticated" as const, stream: "Live" as const, reconnect_epoch: 1 };
    const violation = checkInvariants(broken);
    expect(violation?.id).toBe("INV_CSS_STREAM_REQUIRES_AUTH");
  });

  it("hot-plugs AuthPlugin (API Key + OIDC/Cookie) and all 5 BondPlugins via Effect Layers", async () => {
    const registryLayer = makeBondPluginRegistryLayer([
      OpenMatterBondPluginDescriptor,
      EnvironmentBondPluginDescriptor,
      McpBondPluginDescriptor,
      CodeModeBondPluginDescriptor,
      ServerToolBondPluginDescriptor,
    ]);

    const oidcLayer = makeOidcCookieAuthPluginLayer({
      issuerUrl: "https://idp.openma.ai",
      clientId: "console-v2",
      initialToken: "jwt_test_123",
      workspaceId: "ws_ent",
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reg = yield* BondPluginRegistry;
        const auth = yield* AuthPlugin;
        const headers = yield* auth.getHeaders;
        const all = yield* reg.list;
        const channels = yield* reg.listByKind("channel");
        const mcp = yield* reg.listByKind("mcp");
        const codeMode = yield* reg.listByKind("code_mode");
        const serverTools = yield* reg.listByKind("server_tool");
        return { headers, all, channels, mcp, codeMode, serverTools };
      }).pipe(Effect.provide(Layer.mergeAll(registryLayer, oidcLayer))),
    );

    expect(result.headers.authorization).toBe("Bearer jwt_test_123");
    expect(result.headers["x-openma-workspace"]).toBe("ws_ent");
    expect(result.all.map((p) => p.id)).toEqual([
      "bond-openmatter",
      "bond-environment",
      "bond-mcp",
      "bond-code-mode",
      "bond-server-tool",
    ]);
    expect(result.channels).toHaveLength(1);
    expect(result.channels[0]?.navItems[0]?.route).toBe("/bonds/matter");
    expect(result.mcp[0]?.navItems[0]?.route).toBe("/bonds/mcp");
    expect(result.codeMode[0]?.navItems[0]?.route).toBe("/bonds/code-mode");
    expect(result.serverTools[0]?.navItems[0]?.route).toBe("/bonds/server-tools");
  });
});
