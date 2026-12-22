import assert from "node:assert/strict";
import test from "node:test";

import {
  REQUIRED_PRIMITIVES,
  evaluateProviderPrimitives,
  parseConformanceProviderIds,
  parseSandboxProviderPaths,
  sandboxProviderPrimitiveViolations,
} from "./check-sandbox-provider-primitives.mjs";

const allTrue = () => ({
  ...Object.fromEntries(REQUIRED_PRIMITIVES.map((p) => [p, true])),
  sandboxFactory: false,
  sandboxProvider: false,
});

test("accepts a pure Sandbox SDK v2 provider without legacy v1 sandboxFactory or sandboxProvider", () => {
  const violations = evaluateProviderPrimitives({
    providers: ["pure-v2"],
    observedByProvider: {
      "pure-v2": allTrue(),
    },
  });
  assert.deepEqual(violations, []);
});

test("rejects a provider exporting retired legacy v1 sandboxFactory or sandboxProvider", () => {
  const violations = evaluateProviderPrimitives({
    providers: ["legacy-exports"],
    observedByProvider: {
      "legacy-exports": {
        ...allTrue(),
        sandboxFactory: true,
        sandboxProvider: true,
      },
    },
  });
  assert.deepEqual(violations, [
    'legacy-exports: exports retired legacy v1 "sandboxFactory" — remove it and use Sandbox SDK v2 (./v2 SandboxAdapterPort) only',
    'legacy-exports: exports retired legacy v1 "sandboxProvider" — remove it and use Sandbox SDK v2 (./v2 SandboxAdapterPort) only',
  ]);
});

test("rejects a sandbox provider missing any required harness primitive", () => {
  const violations = evaluateProviderPrimitives({
    providers: ["acme"],
    observedByProvider: {
      acme: { ...allTrue(), duplexProcess: false, managedProcess: false, v2Adapter: false },
    },
  });
  assert.deepEqual(violations, [
    'acme: missing required harness primitive "duplexProcess" (see CONTRIBUTING.md "Harness primitive completeness")',
    'acme: missing required harness primitive "managedProcess" (see CONTRIBUTING.md "Harness primitive completeness")',
    'acme: missing required harness primitive "v2Adapter" (see CONTRIBUTING.md "Harness primitive completeness")',
  ]);
});

test("parsers read SANDBOX_PROVIDER_PATHS and ManagedRuntimeProviderId accurately", () => {
  const parsed = parseSandboxProviderPaths(`
    export const SANDBOX_PROVIDER_PATHS = {
      e2b: "@open-managed-agents/sandbox-adapter-e2b",
      "cloudflare-bridge": "@open-managed-agents/managed-runtime-cloudflare-bridge",
      mabox: "@open-managed-agents/sandbox-adapter-mabox",
    } as const;
  `);
  assert.deepEqual(parsed, [
    { provider: "e2b", modulePath: "@open-managed-agents/sandbox-adapter-e2b" },
    { provider: "cloudflare-bridge", modulePath: "@open-managed-agents/managed-runtime-cloudflare-bridge" },
    { provider: "mabox", modulePath: "@open-managed-agents/sandbox-adapter-mabox" },
  ]);

  const ids = parseConformanceProviderIds(`
    export type ManagedRuntimeProviderId =
      | "e2b"
      | "mabox";
  `);
  assert.deepEqual([...ids].sort(), ["e2b", "mabox"]);
});

test("real repository passes the pure-v2 sandbox provider primitive gate across all 11 providers", () => {
  const { observedByProvider, violations } = sandboxProviderPrimitiveViolations(process.cwd());
  assert.deepEqual(violations, []);
  for (const provider of [
    "e2b",
    "mabox",
    "opensandbox",
    "sandboxplease",
    "boxd",
    "groundbox",
    "sprites",
    "cloudflare-bridge",
    "litebox",
    "boxrun",
    "daytona",
  ]) {
    for (const primitive of REQUIRED_PRIMITIVES) {
      assert.equal(observedByProvider[provider]?.[primitive], true, `${provider} must satisfy ${primitive}`);
    }
    assert.equal(observedByProvider[provider]?.sandboxFactory, false, `${provider} must not export legacy sandboxFactory`);
    assert.equal(observedByProvider[provider]?.sandboxProvider, false, `${provider} must not export legacy sandboxProvider`);
  }
});
