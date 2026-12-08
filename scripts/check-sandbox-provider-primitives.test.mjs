import assert from "node:assert/strict";
import test from "node:test";

import {
  REQUIRED_PRIMITIVES,
  evaluateProviderPrimitives,
  parseConformanceProviderIds,
  parseSandboxProviderPaths,
  sandboxProviderPrimitiveViolations,
} from "./check-sandbox-provider-primitives.mjs";

const allTrue = () => Object.fromEntries(REQUIRED_PRIMITIVES.map((p) => [p, true]));

test("rejects a new sandbox provider missing any required harness primitive", () => {
  const violations = evaluateProviderPrimitives({
    providers: ["acme"],
    observedByProvider: {
      acme: { ...allTrue(), duplexProcess: false, managedProcess: false, v2Adapter: false },
    },
    legacyGaps: {},
  });
  assert.deepEqual(violations, [
    'acme: missing required harness primitive "duplexProcess" (see CONTRIBUTING.md "Harness primitive completeness"; new providers cannot skip primitives)',
    'acme: missing required harness primitive "managedProcess" (see CONTRIBUTING.md "Harness primitive completeness"; new providers cannot skip primitives)',
    'acme: missing required harness primitive "v2Adapter" (see CONTRIBUTING.md "Harness primitive completeness"; new providers cannot skip primitives)',
  ]);
});

test("ratchet fails when a legacy provider closes a gap until the stale allowlist entry is deleted", () => {
  const violations = evaluateProviderPrimitives({
    providers: ["legacy"],
    observedByProvider: { legacy: allTrue() },
    legacyGaps: {
      legacy: { duplexProcess: "old gap now fixed" },
    },
  });
  assert.deepEqual(violations, [
    'legacy: stale LEGACY_PRIMITIVE_GAPS entry for "duplexProcess" — delete it now that the primitive is implemented',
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

test("real repository passes the sandbox provider primitive gate with mabox at zero gaps", () => {
  const { observedByProvider, violations } = sandboxProviderPrimitiveViolations(process.cwd());
  assert.deepEqual(violations, []);
  for (const primitive of REQUIRED_PRIMITIVES) {
    assert.equal(observedByProvider.mabox?.[primitive], true, `mabox must satisfy ${primitive}`);
    assert.equal(observedByProvider.e2b?.[primitive], true, `e2b must satisfy ${primitive}`);
  }
});
