import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

test("release planning lets Changesets derive the prerelease npm tag", async () => {
  const releaseModule = await import("./publish-changesets.mjs").catch(() => ({}));
  assert.equal(
    typeof releaseModule.changesetPublishArgs,
    "function",
    "publish-changesets.mjs must export changesetPublishArgs",
  );

  assert.deepEqual(releaseModule.changesetPublishArgs(), ["publish"]);
});

test("root Cloudflare runtime aliases stay inside the repository checkout", async () => {
  const { default: config } = await import(join(repoRoot, "vitest.config.ts"));

  const aliases = Array.isArray(config.resolve?.alias)
    ? config.resolve.alias
    : [];
  const externalAliases = aliases.flatMap((alias) => {
    if (typeof alias !== "object" || typeof alias.replacement !== "string") return [];
    if (isAbsolute(alias.replacement) || !alias.replacement.startsWith(".")) return [];

    const resolved = resolve(repoRoot, alias.replacement);
    const relativePath = relative(repoRoot, resolved);
    return relativePath === ".." || relativePath.startsWith(`..${sep}`)
      ? [`${String(alias.find)} -> ${alias.replacement}`]
      : [];
  });

  assert.deepEqual(
    externalAliases,
    [],
    `runtime aliases escape the repository checkout: ${externalAliases.join(", ")}`,
  );
});

test("root discovery excludes validation snapshots without excluding production tests", async () => {
  const { default: config } = await import(join(repoRoot, "vitest.config.ts"));
  const excluded = path => (config.test?.exclude ?? []).some(pattern => matchesGlob(path, pattern));
  for (const path of [".validation/source-copy/test/copy.test.ts", "probe.validation/review/copy.test.ts", "packages/example/.validation/copy.test.ts"]) {
    assert.equal(excluded(path), true, `validation snapshot would be collected: ${path}`);
  }
  assert.equal(excluded("apps/agent/tests/session-do-work-lease.test.ts"), false);
});

test("root Cloudflare test discovery excludes generated and Node-only trees", () => {
  const buildDir = mkdtempSync(join(repoRoot, "apps/agent/build-vitest-discovery-"));
  const fixturePath = join(buildDir, "generated-artifact.test.ts");
  const relativeFixturePath = relative(repoRoot, fixturePath).split(sep).join("/");

  try {
    writeFileSync(
      fixturePath,
      'import { test } from "vitest";\ntest("generated artifact", () => {});\n',
    );

    const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const result = spawnSync(
      pnpm,
      ["exec", "vitest", "list", "--filesOnly", "--staticParse"],
      { cwd: repoRoot, encoding: "utf8" },
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
    const collectedFiles = result.stdout.split(/\r?\n/).filter(Boolean);
    assert.ok(
      !collectedFiles.includes(relativeFixturePath),
      `generated test artifact was collected by the root Cloudflare test project: ${relativeFixturePath}`,
    );
    const nodeOnlyPackageTests = collectedFiles.filter((path) =>
      path === "scripts/record-worker-source.test.mjs" ||
      path === "scripts/check-sandbox-provider-primitives.test.mjs" ||
      path === "scripts/check-dependency-sources.test.mjs" ||
      path === "scripts/ci-console-e2e-scope.test.mjs" ||
      path === "scripts/migration-compatibility.test.mjs" ||
      path === "scripts/release-check.test.mjs" ||
      path === "scripts/release-check.history.test.mjs" ||
      path === "scripts/setup-cf.test.mjs" ||
      path === "scripts/setup-fly.test.mjs" ||
      path === "scripts/start-render.test.mjs" ||
      path === "scripts/bootstrap-model-card.test.mjs" ||
      path === "scripts/live-certification.test.mjs" ||
      path === "scripts/offline-certification.test.mjs" ||
      path === "scripts/cost-attribution-certification.test.mjs" ||
      path === "scripts/local-release-certification.test.mjs" ||
      path === "scripts/deepseek-live-certification.test.mjs" ||
      path === "scripts/harness-in-sandbox-live-certification.test.mjs" ||
      // The code-mode adapter keeps QuickJS in a worker thread
      // (node:worker_threads), which workerd has no module for.
      path === "packages/agent-harness/test/codemode.test.ts" || [
        "apps/main-fly/",
        "apps/main-vercel/",
        "packages/platform-vercel/",
        "packages/acp-runtime/",
        "packages/cli/",
        "packages/core/",
        "packages/server/",
        "packages/environment-activation-",
        "packages/environment-dispatch-",
        "packages/harness-runtime-acp/",
        "packages/managed-agents-runtime/",
        "packages/openai-agents-api/",
        "packages/openai-agents-compat/",
        "packages/openai-agents-sdk-audit/",
        "packages/session-runtime-sql/test/",
        "packages/sandbox/test/",
      ].some((prefix) => path.startsWith(prefix)),
    );
    assert.deepEqual(
      nodeOnlyPackageTests,
      [],
      `Node-only package tests were collected by the root Cloudflare test project: ${nodeOnlyPackageTests.join(", ")}`,
    );
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
});

test("root Cloudflare config ignores only the workerd onUserConsoleLog RPC teardown error", async () => {
  const { default: config } = await import(join(repoRoot, "vitest.config.ts"));
  const onUnhandledError = config.test?.onUnhandledError;
  assert.equal(typeof onUnhandledError, "function");

  const consoleTeardownMessage =
    '[vitest-worker]: Closing rpc while "onUserConsoleLog" was pending';

  // Vitest serializes worker rejections across MessagePort via serializeValue(),
  // producing a null-prototype object rather than an Error instance.
  const serializedRejection = Object.assign(Object.create(null), {
    name: "EnvironmentTeardownError",
    message: consoleTeardownMessage,
    type: "Unhandled Rejection",
  });
  assert.equal(onUnhandledError(serializedRejection), false);

  const errorInstance = new Error(consoleTeardownMessage);
  errorInstance.name = "EnvironmentTeardownError";
  assert.equal(onUnhandledError(errorInstance), false);
  assert.equal(
    onUnhandledError(Object.assign(new Error(consoleTeardownMessage), {
      name: "EnvironmentTeardownError",
      type: "Unhandled Rejection",
    })),
    false,
  );

  // Other EnvironmentTeardownError cases and real failures must remain fatal.
  for (const error of [
    Object.assign(Object.create(null), {
      name: "EnvironmentTeardownError",
      message: '[vitest-worker]: Closing rpc while "resolve" was pending',
      type: "Unhandled Rejection",
    }),
    Object.assign(Object.create(null), {
      name: "EnvironmentTeardownError",
      message: '[vitest-worker]: Closing rpc while "fetch" was pending',
      type: "Unhandled Rejection",
    }),
    Object.assign(Object.create(null), {
      name: "EnvironmentTeardownError",
      message: "Cannot load 'foo' after the environment was torn down.",
      type: "Unhandled Rejection",
    }),
    Object.assign(Object.create(null), {
      name: "EnvironmentTeardownError",
      message: consoleTeardownMessage,
      type: "Uncaught Exception",
    }),
    Object.assign(new Error(consoleTeardownMessage), { type: "Unhandled Rejection" }),
    Object.assign(new TypeError(consoleTeardownMessage), { type: "Unhandled Rejection" }),
  ]) {
    assert.notEqual(onUnhandledError(error), false);
  }
});
