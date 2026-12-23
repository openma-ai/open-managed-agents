import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  GENERATED_ILVM_TS_DIR,
  buildIlvmChecks,
  discoverProtocolSpecs,
  discoverProtocolTsTargets,
  isCiEnv,
  parseProtocolModuleHeader,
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

test("discoverProtocolSpecs, discoverProtocolTsTargets, and buildIlvmChecks cover spec/protocols/*.ilvm", () => {
  const root = makeTempDir();
  try {
    assert.deepEqual(discoverProtocolSpecs(root), []);
    assert.deepEqual(discoverProtocolTsTargets(root), []);
    assert.equal(buildIlvmChecks(root).length, 3);

    const protocolsDir = join(root, "spec", "protocols");
    mkdirSync(protocolsDir, { recursive: true });
    writeFileSync(join(protocolsDir, "z_proto.ilvm"), "module z_proto version 2\n");
    writeFileSync(join(protocolsDir, "a_proto.ilvm"), "module a_proto version 1\n");
    writeFileSync(join(protocolsDir, "README.md"), "# ignored\n");

    assert.deepEqual(parseProtocolModuleHeader("// comment\nmodule foo_bar version 3\n"), {
      name: "foo_bar",
      version: "3",
      emittedFile: "foo_bar_v3.ts",
    });

    assert.deepEqual(discoverProtocolSpecs(root), [
      "spec/protocols/a_proto.ilvm",
      "spec/protocols/z_proto.ilvm",
    ]);
    assert.deepEqual(discoverProtocolTsTargets(root), []);

    // Adding a matching generated TS file under packages/session-runtime-contract/src/ilvm/ registers it automatically.
    const generatedDir = join(root, GENERATED_ILVM_TS_DIR);
    mkdirSync(generatedDir, { recursive: true });
    writeFileSync(join(generatedDir, "a_proto_v1.ts"), "// generated\n");
    assert.deepEqual(discoverProtocolTsTargets(root), [
      {
        protocolPath: "spec/protocols/a_proto.ilvm",
        emittedFile: "a_proto_v1.ts",
        targetPath: `${GENERATED_ILVM_TS_DIR}/a_proto_v1.ts`,
      },
    ]);

    const checks = buildIlvmChecks(root);
    assert.equal(checks.length, 7);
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
    ]);
    assert.deepEqual(checks[4].args, [
      "check",
      "spec/protocols/a_proto.ilvm",
      "--fairness",
      "weak",
      "--mutate",
    ]);
    assert.deepEqual(checks[5].args, [
      "check",
      "spec/protocols/z_proto.ilvm",
      "--fairness",
      "weak",
    ]);
    assert.deepEqual(checks[6].args, [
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

test("runIlvmChecks executes all checks sequentially, verifies zero-drift TS codegen, and fails fast on drift or error", () => {
  const root = makeTempDir();
  try {
    mkdirSync(join(root, "spec", "protocols"), { recursive: true });
    writeFileSync(join(root, "spec", "protocols", "lease.ilvm"), "module lease version 1\n");
    mkdirSync(join(root, GENERATED_ILVM_TS_DIR), { recursive: true });
    writeFileSync(join(root, GENERATED_ILVM_TS_DIR, "lease_v1.ts"), "// @generated exact\n");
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
        if (args[0] === "build" && args[2] === "--emit" && args[3] === "ts") {
          const outDir = args[5];
          writeFileSync(join(outDir, "lease_v1.ts"), "// @generated exact\n");
        }
        return { status: 0 };
      },
    });
    assert.equal(passResult.ok, true);
    assert.equal(passResult.checksRun, 6);
    assert.equal(calls.length, 6);

    // Drift in committed generated TS file must fail with clear regeneration instructions.
    const driftErrors = [];
    const driftResult = runIlvmChecks({
      root,
      argv: ["--require"],
      env: { ILVM_BIN: fakeBin },
      log: () => {},
      errorLog: (m) => driftErrors.push(m),
      spawn: (_bin, args) => {
        if (args[0] === "build" && args[2] === "--emit" && args[3] === "ts") {
          const outDir = args[5];
          writeFileSync(join(outDir, "lease_v1.ts"), "// @generated fresh\n");
        }
        return { status: 0 };
      },
    });
    assert.equal(driftResult.ok, false);
    assert.equal(driftResult.exitCode, 1);
    assert.ok(
      driftErrors.some((m) =>
        m.includes("drifted") &&
        m.includes("ilvm build spec/protocols/lease.ilvm --emit ts --out packages/session-runtime-contract/src/ilvm"),
      ),
      `expected drift message with regen command, got: ${JSON.stringify(driftErrors)}`,
    );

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
    assert.equal(failCalls.length, 2, "must fail fast on step 2 without running later steps");
    assert.ok(failErrors.some((m) => m.includes("exit 2")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runIlvmChecks fails closed when a required protocol TS target file is missing", () => {
  for (const [specName, header, expectedTarget] of [
    [
      "node_turn_lifecycle.ilvm",
      "module node_turn_lifecycle version 1\n",
      "packages/session-runtime-contract/src/ilvm/node_turn_lifecycle_v1.ts",
    ],
    [
      "cf_turn_settlement.ilvm",
      "module cf_turn_settlement version 1\n",
      "packages/session-runtime-contract/src/ilvm/cf_turn_settlement_v1.ts",
    ],
  ]) {
    const root = makeTempDir();
    try {
      mkdirSync(join(root, "spec", "protocols"), { recursive: true });
      writeFileSync(join(root, "spec", "protocols", specName), header);
      const fakeBin = createFakeBinary(join(root, "ilvm"));
      const errors = [];
      const result = runIlvmChecks({
        root,
        argv: ["--require"],
        env: { ILVM_BIN: fakeBin },
        log: () => {},
        errorLog: (m) => errors.push(m),
        spawn: () => ({ status: 0 }),
      });
      assert.equal(result.ok, false);
      assert.equal(result.exitCode, 1);
      assert.ok(
        errors.some((m) =>
          m.includes("missing committed file") &&
          m.includes(expectedTarget),
        ),
        `expected missing file error for ${specName}, got: ${JSON.stringify(errors)}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
