import { describe, expect, it } from "vitest";

import {
  SANDBOX_PROVIDER_PATHS,
  resolveSandboxProviderForEnvironment,
  resolveSandboxProviderModule,
} from "../src/sandbox-provider";

describe("main-node sandbox provider selection", () => {
  it("resolves supported isolated providers", () => {
    expect(resolveSandboxProviderModule(" E2B ")).toEqual({
      provider: "e2b",
      modulePath: "@open-managed-agents/sandbox-adapter-e2b",
    });
    expect(resolveSandboxProviderModule(" OpenSandbox ")).toEqual({
      provider: "opensandbox",
      modulePath: "@open-managed-agents/sandbox-adapter-opensandbox",
    });
    expect(resolveSandboxProviderModule("boxlite")).toEqual({
      provider: "boxlite",
      modulePath: "@open-managed-agents/sandbox-adapter-litebox",
    });
    expect(resolveSandboxProviderModule(" Groundbox ")).toEqual({
      provider: "groundbox",
      modulePath: "@open-managed-agents/sandbox-adapter-groundbox",
    });
    expect(resolveSandboxProviderModule("Sprites")).toEqual({
      provider: "sprites",
      modulePath: "@open-managed-agents/managed-runtime-sprites",
    });
    expect(resolveSandboxProviderModule(" Mabox ")).toEqual({
      provider: "mabox",
      modulePath: "@open-managed-agents/sandbox-adapter-mabox",
    });
    expect(resolveSandboxProviderModule(" boxd ")).toEqual({
      provider: "boxd",
      modulePath: "@open-managed-agents/sandbox-adapter-boxd",
    });
  });

  it.each([undefined, "", "   "])(
    "requires an explicit provider (%s)",
    (provider) => {
      expect(() => resolveSandboxProviderModule(provider)).toThrow(
        /SANDBOX_PROVIDER is required/,
      );
    },
  );

  it.each(["subprocess", " SubProcess "])(
    "rejects the non-isolated subprocess adapter (%s)",
    (provider) => {
      expect(() => resolveSandboxProviderModule(provider)).toThrow(
        /subprocess.*test-only/i,
      );
    },
  );

  it.each([
    ["opensandbox", "createOpenSandboxV2Adapter"],
    ["groundbox", "createGroundboxV2Adapter"],
    ["mabox", "createMaboxV2Adapter"],
    ["sandboxplease", "createSandboxPleaseV2Adapter"],
    ["boxd", "createBoxdV2Adapter"],
    ["e2b", "createE2BV2Adapter"],
    ["sprites", "createSpritesV2Adapter"],
    ["cloudflare-bridge", "createCloudflareBridgeV2Adapter"],
    ["litebox", "createLiteBoxV2Adapter"],
    ["boxrun", "createBoxRunV2Adapter"],
    ["daytona", "createDaytonaV2Adapter"],
  ] as const)("loads %s as a pure Sandbox SDK v2 provider without legacy v1 exports", async (provider, v2Export) => {
    const selection = resolveSandboxProviderModule(provider);
    const adapter = await import(selection.modulePath);
    expect(adapter).not.toHaveProperty("sandboxFactory");
    expect(adapter).not.toHaveProperty("sandboxProvider");
    const v2 = await import(`${selection.modulePath}/v2`);
    expect(v2[v2Export]).toBeTypeOf("function");
  });

  it("does not expose subprocess as a production provider", () => {
    expect(SANDBOX_PROVIDER_PATHS).not.toHaveProperty("subprocess");
  });

  it("allows the deterministic local adapter only through the test-only selector", () => {
    expect(resolveSandboxProviderForEnvironment({
      NODE_ENV: "test",
      OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    })).toEqual({
      provider: "test-local-subprocess",
      modulePath: "@open-managed-agents/sandbox/adapters/local-subprocess",
    });
    expect(() => resolveSandboxProviderForEnvironment({
      NODE_ENV: "production",
      OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
      SANDBOX_PROVIDER: "litebox",
    })).toThrow(/test-only/i);
  });

  it("lists the isolated providers when selection is invalid", () => {
    expect(() => resolveSandboxProviderModule("unknown")).toThrow(
      /sprites, litebox, boxlite, boxrun, daytona, opensandbox, e2b, groundbox, sandboxplease, cloudflare-bridge, mabox, boxd/,
    );
  });
});
