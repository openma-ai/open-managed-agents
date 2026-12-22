/**
 * Shared ADR 0016 workspace-root & `/oma` platform-root conformance suite.
 *
 * Every session sandbox adapter calls {@link verifyWorkspaceRootConformance}
 * in its unit tests to prove:
 *   1. When the image/container WORKDIR is set (e.g. `/app`),
 *      `resolveWorkspaceRoot()` and `workspaceRootOf()` return `/app`,
 *      `exec()` / `spawnDuplexProcess()` / relative file operations target
 *      `/app`, and `PLATFORM_ROOT` (`/oma`) is prepared outside `/app`.
 *   2. When the image/container WORKDIR is unset (`""`) or root (`"/"`),
 *      `resolveWorkspaceRoot()` falls back to `DEFAULT_WORKSPACE_ROOT`
 *      (`/workspace`) and commands/files/platform-root follow it.
 *   3. When the provider's working-directory probe returns invalid output
 *      (relative path, parent traversal, multiline output) or fails,
 *      creation fails explicitly instead of guessing `/workspace`.
 */
import {
  DEFAULT_WORKSPACE_ROOT,
  PLATFORM_ROOT,
  workspaceRootOf,
  type SandboxPort,
} from "./ports";

export interface WorkspaceRootObservation {
  /** The acquired/created sandbox under test. */
  readonly sandbox: SandboxPort;
  /** Optional provider-level observation asserted after exercising the sandbox. */
  assertExecCwd?(expectedRoot: string): void | Promise<void>;
  /** Optional provider-level assertion that PLATFORM_ROOT (`/oma`) was initialized. */
  assertPlatformRootPrepared?(): void | Promise<void>;
  /** Optional cleanup hook run in a `finally` block. */
  cleanup?(): void | Promise<void>;
}

export interface WorkspaceRootConformanceAdapter {
  /** Human-readable provider name used in assertion errors. */
  readonly name: string;
  /** Create/acquire a sandbox whose container/image reports `observedWorkdir`
   * on an explicit-cwd-free working-directory probe (e.g. `"/app"`, `"/"`, `""`,
   * or invalid `"relative/path"`). */
  create(input: {
    observedWorkdir: string;
    probeExitCode?: number;
  }): Promise<WorkspaceRootObservation>;
  /** Set false only when the adapter cannot reject probes (e.g. static config). */
  readonly supportsProbeValidation?: boolean;
  /** Set false if the adapter's mock does not support relative `writeFile`/`readFile`. */
  readonly verifyRelativeFiles?: boolean;
  /** Set false if the adapter's mock does not exercise `exec("true")` after create. */
  readonly verifyExec?: boolean;
}

function assertEqual(actual: unknown, expected: unknown, context: string): void {
  if (actual !== expected) {
    throw new Error(`${context}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function exerciseResolvedRoot(
  adapter: WorkspaceRootConformanceAdapter,
  observedWorkdir: string,
  expectedRoot: string,
): Promise<void> {
  const obs = await adapter.create({ observedWorkdir });
  try {
    if (typeof obs.sandbox.resolveWorkspaceRoot !== "function") {
      throw new Error(`${adapter.name}: sandbox must implement resolveWorkspaceRoot()`);
    }
    const resolved = await obs.sandbox.resolveWorkspaceRoot();
    assertEqual(resolved, expectedRoot, `${adapter.name} resolveWorkspaceRoot(${JSON.stringify(observedWorkdir)})`);
    assertEqual(
      await workspaceRootOf(obs.sandbox),
      expectedRoot,
      `${adapter.name} workspaceRootOf(${JSON.stringify(observedWorkdir)})`,
    );

    if (adapter.verifyExec !== false) {
      await obs.sandbox.exec("true");
    }
    if (obs.assertExecCwd !== undefined) {
      await obs.assertExecCwd(expectedRoot);
    }
    if (obs.assertPlatformRootPrepared !== undefined) {
      await obs.assertPlatformRootPrepared();
    }
    if (adapter.verifyRelativeFiles !== false) {
      await obs.sandbox.writeFile("oma-conformance.txt", `root:${expectedRoot}`);
      const content = await obs.sandbox.readFile("oma-conformance.txt");
      assertEqual(content, `root:${expectedRoot}`, `${adapter.name} relative readFile in ${expectedRoot}`);
      const absolute = await obs.sandbox.readFile(`${expectedRoot}/oma-conformance.txt`);
      assertEqual(absolute, `root:${expectedRoot}`, `${adapter.name} absolute readFile in ${expectedRoot}`);
      if (expectedRoot === PLATFORM_ROOT || expectedRoot.startsWith(`${PLATFORM_ROOT}/`)) {
        throw new Error(`${adapter.name}: workspace root ${expectedRoot} must not overlap ${PLATFORM_ROOT}`);
      }
    }
  } finally {
    await obs.cleanup?.();
  }
}

async function expectRejected(
  label: string,
  operation: () => Promise<WorkspaceRootObservation>,
): Promise<void> {
  let succeeded: WorkspaceRootObservation | undefined;
  try {
    succeeded = await operation();
  } catch {
    return;
  }
  await succeeded.cleanup?.();
  throw new Error(`${label}: expected creation to fail explicitly, but it succeeded`);
}

/**
 * Runs the complete ADR 0016 workspace-root conformance matrix against one adapter:
 * - explicit image `WORKDIR` (`/app`, `/app/nested/`)
 * - unset `WORKDIR` (`""`) and container root (`"/"`) -> `DEFAULT_WORKSPACE_ROOT` (`/workspace`)
 * - invalid probe outputs (relative path, `..` traversal, multiline) & non-zero probe exit -> explicit failure
 */
export async function verifyWorkspaceRootConformance(
  adapter: WorkspaceRootConformanceAdapter,
): Promise<void> {
  await exerciseResolvedRoot(adapter, "/app", "/app");
  await exerciseResolvedRoot(adapter, "/app/service/\n", "/app/service");

  await exerciseResolvedRoot(adapter, "/", DEFAULT_WORKSPACE_ROOT);
  await exerciseResolvedRoot(adapter, "", DEFAULT_WORKSPACE_ROOT);

  if (adapter.supportsProbeValidation !== false) {
    for (const bad of ["relative/app", "/app/../escape", "/app\n/other"]) {
      await expectRejected(`${adapter.name} invalid probe ${JSON.stringify(bad)}`, () =>
        adapter.create({ observedWorkdir: bad }),
      );
    }
    await expectRejected(`${adapter.name} failing probe exit=1`, () =>
      adapter.create({ observedWorkdir: "/app", probeExitCode: 1 }),
    );
  }
}
