import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkFvddBoundaries, parseSpecInvariants } from "./check-fvdd-boundaries.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function withTempFvddFixture(mutate, options) {
  const root = mkdtempSync(join(tmpdir(), "fvdd-boundary-test-"));
  try {
    cpSync(join(repoRoot, "spec/invariants.md"), join(root, "spec/invariants.md"));
    cpSync(join(repoRoot, "spec/ledger.ilvm"), join(root, "spec/ledger.ilvm"));
    cpSync(join(repoRoot, "packages/session-fsm"), join(root, "packages/session-fsm"), {
      recursive: true,
      filter: (src) => !src.includes("node_modules"),
    });
    mutate(root);
    return checkFvddBoundaries(root, options);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("FVDD boundary check passes cleanly on repository Ring-1 packages and spec ledger", () => {
  const result = checkFvddBoundaries(repoRoot);
  assert.deepEqual(result.violations, []);
  assert.ok(result.specInvariantsCount >= 25);
});

test("parseSpecInvariants supports both 7-column ILVM ledger tables and legacy 6-column tables", () => {
  const ilvmTable = [
    "| ID | Category | Plain-Language Guarantee | Formal Statement | Core Module / Formal Target | Verification Gate | Negative Anti-Vacuity Test |",
    "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
    "| `INV-S1` | Safety | Monotonic seq | `appliedSeq` never decreases (a \\| b) | `packages/session-fsm/src/session-projection/invariants.ts` | Slot 2 (BFS) | `test_neg_seq_regression` |",
  ].join("\n");
  const parsedIlvm = parseSpecInvariants(ilvmTable);
  assert.equal(parsedIlvm.length, 1);
  assert.equal(parsedIlvm[0].id, "INV-S1");
  assert.equal(parsedIlvm[0].category, "Safety");
  assert.equal(parsedIlvm[0].guarantee, "Monotonic seq");
  assert.equal(parsedIlvm[0].formal, "`appliedSeq` never decreases (a | b)");
  assert.equal(parsedIlvm[0].owner, "`packages/session-fsm/src/session-projection/invariants.ts`");
  assert.equal(parsedIlvm[0].gate, "Slot 2 (BFS)");
  assert.equal(parsedIlvm[0].negativeCase, "`test_neg_seq_regression`");

  const legacyTable = [
    "| ID | Category | Statement | Core Owner | Verification Slot & Gate | Anti-Vacuity Negative Case |",
    "| :--- | :--- | :--- | :--- | :--- | :--- |",
    "| `INV-SEC1` | Security | Tenant isolation | `packages/sandbox-gateway/src/sandbox-token-authority.ts` | Slot 3 | `test_neg_cross_session_token` |",
  ].join("\n");
  const parsedLegacy = parseSpecInvariants(legacyTable);
  assert.equal(parsedLegacy.length, 1);
  assert.equal(parsedLegacy[0].id, "INV-SEC1");
  assert.equal(parsedLegacy[0].statement, "Tenant isolation");
  assert.equal(parsedLegacy[0].owner, "`packages/sandbox-gateway/src/sandbox-token-authority.ts`");
  assert.equal(parsedLegacy[0].gate, "Slot 3");
  assert.equal(parsedLegacy[0].negativeCase, "`test_neg_cross_session_token`");
});

test("checkFvddBoundaries requires spec/ledger.ilvm for default specPath but allows custom specPath fixtures", () => {
  const missingLedger = withTempFvddFixture((root) => {
    rmSync(join(root, "spec/ledger.ilvm"));
  });
  assert.ok(
    missingLedger.violations.some((v) => v.includes("spec/ledger.ilvm")),
    `expected missing spec/ledger.ilvm violation, got: ${JSON.stringify(missingLedger.violations)}`,
  );

  const customSpec = withTempFvddFixture((root) => {
    rmSync(join(root, "spec/ledger.ilvm"));
    mkdirSync(join(root, "custom"), { recursive: true });
    cpSync(join(root, "spec/invariants.md"), join(root, "custom/invariants.md"));
  }, { specPath: "custom/invariants.md" });
  assert.deepEqual(customSpec.violations, []);
});

test("anti-vacuity: test_neg_core_impurity_lint catches Date.now, async/await, external deps, missing FSM files, and unknown INV IDs", () => {
  const withClock = withTempFvddFixture((root) => {
    const target = join(root, "packages/session-fsm/src/session-turn/transition.ts");
    writeFileSync(target, `${readTarget(target)}\nexport function badClock() { return Date.now(); }\n`);
  });
  assert.ok(
    withClock.violations.some((v) => v.includes("wall-clock/Date access")),
    `expected wall-clock/Date access violation, got: ${JSON.stringify(withClock.violations)}`,
  );

  const withAsync = withTempFvddFixture((root) => {
    const target = join(root, "packages/session-fsm/src/session-turn/transition.ts");
    writeFileSync(target, `${readTarget(target)}\nexport async function badAsync() {}\n`);
  });
  assert.ok(
    withAsync.violations.some((v) => v.includes("async keyword")),
    `expected async keyword violation, got: ${JSON.stringify(withAsync.violations)}`,
  );

  const withExternalDep = withTempFvddFixture((root) => {
    const pkgPath = join(root, "packages/session-fsm/package.json");
    const pkg = JSON.parse(readTarget(pkgPath));
    pkg.dependencies = { effect: "^3.22.1" };
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  });
  assert.ok(
    withExternalDep.violations.some((v) => v.includes('dependency "effect"')),
    `expected external dependency violation, got: ${JSON.stringify(withExternalDep.violations)}`,
  );

  const withMissingFile = withTempFvddFixture((root) => {
    rmSync(join(root, "packages/session-fsm/src/session-turn/invariants.ts"));
  });
  assert.ok(
    withMissingFile.violations.some((v) => v.includes("session-turn/invariants.ts")),
    `expected missing 5-file module violation, got: ${JSON.stringify(withMissingFile.violations)}`,
  );

  const withUnknownInv = withTempFvddFixture((root) => {
    const invPath = join(root, "packages/session-fsm/src/session-turn/invariants.ts");
    writeFileSync(invPath, `${readTarget(invPath)}\n// INV-S999 phantom\n`);
  });
  assert.ok(
    withUnknownInv.violations.some((v) => v.includes("INV-S999")),
    `expected unknown INV-S999 alignment violation, got: ${JSON.stringify(withUnknownInv.violations)}`,
  );

  const withMissingNegCase = withTempFvddFixture((root) => {
    const specFile = join(root, "spec/invariants.md");
    writeFileSync(specFile, readTarget(specFile).replace("`test_neg_seq_regression`", "none"));
  });
  assert.ok(
    withMissingNegCase.violations.some((v) => v.includes("anti-vacuity test_neg_*")),
    `expected missing anti-vacuity violation, got: ${JSON.stringify(withMissingNegCase.violations)}`,
  );

  const withMissingBfs = withTempFvddFixture((root) => {
    rmSync(join(root, "packages/session-fsm/test/session-turn.bfs.test.ts"));
  });
  assert.ok(
    withMissingBfs.violations.some((v) => v.includes("session-turn.bfs.test.ts")),
    `expected missing Slot 2 BFS test violation, got: ${JSON.stringify(withMissingBfs.violations)}`,
  );
});

function readTarget(path) {
  return readFileSync(path, "utf8");
}
