import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildIlvmChecks,
  discoverProtocolSpecs,
  isCiEnv,
  resolveIlvmBinary,
  runIlvmChecks,
} from "./check-ilvm.mjs";

function makeTempDir(prefix = "check-ilvm-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createFakeBinary(filePath, content = "#!/bin/sh\nexit 0\n") {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

test("isCiEnv treats CI=true and CI=1 as CI", () => {
  assert.equal(isCiEnv({ CI: "true" }), true);
  assert.equal(isCiEnv({ CI: "1" }), true);
  assert.equal(isCiEnv({ CI: "false" }), false);
  assert.equal(isCiEnv({}), false);
});

test("resolveIlvmBinary checks ILVM_BIN, then PATH, then $HOME/.local/bin/ilvm", () => {
  const root = makeTempDir();
  try {
    const explicitBin = createFakeBinary(join(root, "explicit-ilvm"));
    const pathDir = join(root, "path-bin");
    const homeDir = join(root, "home");
    const localBinDir = join(homeDir, ".local", "bin");
    mkdirSync(pathDir, { recursive: true });
    mkdirSync(localBinDir, { recursive: true });
    const pathBin = createFakeBinary(join(pathDir, "ilvm"));
    const homeBin = createFakeBinary(join(localBinDir, "ilvm"));

    assert.equal(
      resolveIlvmBinary({ ILVM_BIN: explicitBin, PATH: pathDir, HOME: homeDir }),
      explicitBin,
    );
    assert.equal(
      resolveIlvmBinary({ PATH: pathDir, HOME: homeDir }),
      pathBin,
    );
    assert.equal(
      resolveIlvmBinary({ PATH: join(root, "empty"), HOME: homeDir }),
      homeBin,
    );
    assert.equal(
      resolveIlvmBinary({ PATH: join(root, "empty"), HOME: join(root, "no-home") }),
      null,
    );
    // Explicit ILVM_BIN pointing to a missing file fails closed instead of silently falling through.
    assert.equal(
      resolveIlvmBinary({ ILVM_BIN: join(root, "missing"), PATH: pathDir, HOME: homeDir }),
      null,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("discoverProtocolSpecs and buildIlvmChecks include spec/protocols/*.ilvm when present", () => {
  const root = makeTempDir();
  try {
    assert.deepEqual(discoverProtocolSpecs(root), []);
    assert.equal(buildIlvmChecks(root).length, 3);

    const protocolsDir = join(root, "spec", "protocols");
    mkdirSync(protocolsDir, { recursive: true });
    writeFileSync(join(protocolsDir, "z_proto.ilvm"), "module z version 1\n");
    writeFileSync(join(protocolsDir, "a_proto.ilvm"), "module a version 1\n");
    writeFileSync(join(protocolsDir, "README.md"), "# ignored\n");

    assert.deepEqual(discoverProtocolSpecs(root), [
      "spec/protocols/a_proto.ilvm",
      "spec/protocols/z_proto.ilvm",
    ]);

    const checks = buildIlvmChecks(root);
    assert.equal(checks.length, 5);
    assert.deepEqual(checks[0].args, [
      "check",
      "spec/ledger.ilvm",
      "--root",
      ".",
      "--require-prefix",
      "INV-S,INV-L,INV-SEC",
      "--verify-markdown",
      "spec/invariants.md",
    ]);
    assert.deepEqual(checks[1].args, [
      "build",
      "spec/ledger.ilvm",
      "--emit",
      "markdown",
      "--out",
      "spec/invariants.md",
      "--check",
    ]);
    assert.deepEqual(checks[2].args, [
      "fsm-scan",
      "packages/session-fsm/src",
      "--ast",
      "--purity-check",
    ]);
    assert.deepEqual(checks[3].args, [
      "check",
      "spec/protocols/a_proto.ilvm",
      "--fairness",
      "weak",
      "--mutate",
    ]);
    assert.deepEqual(checks[4].args, [
      "check",
      "spec/protocols/z_proto.ilvm",
      "--fairness",
      "weak",
      "--mutate",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runIlvmChecks skips with install hint locally when ilvm is missing, and fails closed on --require or CI", () => {
  const root = makeTempDir();
  try {
    const emptyEnv = { PATH: "", HOME: join(root, "empty-home") };

    const localLogs = [];
    const localErrors = [];
    const localResult = runIlvmChecks({
      root,
      argv: [],
      env: emptyEnv,
      log: (m) => localLogs.push(m),
      errorLog: (m) => localErrors.push(m),
    });
    assert.equal(localResult.ok, true);
    assert.equal(localResult.exitCode, 0);
    assert.equal(localResult.skipped, true);
    assert.equal(localErrors.length, 0);
    assert.ok(localLogs.some((m) => m.includes("hrhrng/ilvm") && m.includes("v1.1.0")));

    const requireErrors = [];
    const requireResult = runIlvmChecks({
      root,
      argv: ["--require"],
      env: emptyEnv,
      log: () => {},
      errorLog: (m) => requireErrors.push(m),
    });
    assert.equal(requireResult.ok, false);
    assert.equal(requireResult.exitCode, 1);
    assert.ok(requireErrors.some((m) => m.includes("hrhrng/ilvm") && m.includes("v1.1.0")));

    for (const ciValue of ["true", "1"]) {
      const ciErrors = [];
      const ciResult = runIlvmChecks({
        root,
        argv: [],
        env: { ...emptyEnv, CI: ciValue },
        log: () => {},
        errorLog: (m) => ciErrors.push(m),
      });
      assert.equal(ciResult.ok, false);
      assert.equal(ciResult.exitCode, 1);
      assert.ok(ciErrors.length > 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runIlvmChecks executes all checks sequentially and fails fast on non-zero exit", () => {
  const root = makeTempDir();
  try {
    mkdirSync(join(root, "spec", "protocols"), { recursive: true });
    writeFileSync(join(root, "spec", "protocols", "lease.ilvm"), "module lease version 1\n");
    const fakeBin = createFakeBinary(join(root, "ilvm"));

    const calls = [];
    const passResult = runIlvmChecks({
      root,
      argv: ["--require"],
      env: { ILVM_BIN: fakeBin },
      log: () => {},
      errorLog: () => {},
      spawn: (bin, args) => {
        calls.push({ bin, args });
        return { status: 0 };
      },
    });
    assert.equal(passResult.ok, true);
    assert.equal(passResult.checksRun, 4);
    assert.equal(calls.length, 4);

    const failCalls = [];
    const failErrors = [];
    const failResult = runIlvmChecks({
      root,
      argv: ["--require"],
      env: { ILVM_BIN: fakeBin },
      log: () => {},
      errorLog: (m) => failErrors.push(m),
      spawn: (bin, args) => {
        failCalls.push({ bin, args });
        return { status: failCalls.length === 2 ? 2 : 0 };
      },
    });
    assert.equal(failResult.ok, false);
    assert.equal(failResult.exitCode, 2);
    assert.equal(failCalls.length, 2, "must fail fast on step 2 without running steps 3 or 4");
    assert.ok(failErrors.some((m) => m.includes("exit 2")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
